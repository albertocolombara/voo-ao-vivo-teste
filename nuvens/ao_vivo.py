"""
Nuvens quase ao vivo para a janela do Termi (processo permanente na VM: termi-nuvens-ao-vivo).

Fontes (NASA GIBS, grade EPSG:4326, nível 4: 20 × 10 blocos de 18°, 512 px, ~4 km por pixel):
- GOES-Leste e GOES-Oeste, infravermelho limpo (ABI banda 13), a cada 10 min, ~25 min de atraso.
  Dados da NOAA, domínio público. Funciona de dia e de noite.
- VIIRS (NOAA-20), máscara de nuvens diária (nuvens/gerar.py), onde os geoestacionários não
  enxergam bem: Europa, África, Ásia, Oceania e polos. O Himawari fica de fora até confirmar a
  licença dos dados da JMA para uso comercial.

Como vira nuvem: o infravermelho dá a temperatura do topo do que o satélite vê. Nuvem é mais fria
que a superfície embaixo dela. Para cada pixel (a ~8 km) e cada hora do dia, o processo guarda a
temperatura de "céu limpo": a mais quente vista nos últimos dias naquela hora, esquecendo 0,1 °C por
atualização (acompanha a mudança das estações). Nuvem = quanto o pixel está mais frio que o céu
limpo (de 3 °C = nada a 13 °C = nuvem cheia), e o que está abaixo de -20 °C é sempre nuvem. Na
instalação, `--preparar 3` monta essa referência com os 3 dias anteriores (o GIBS guarda 90 dias).

Mistura: o geoestacionário vale inteiro até 55° de distância do ponto abaixo do satélite e some até
68° (perto da borda do disco a imagem fica muito inclinada); no resto, VIIRS.

Saída: os mesmos arquivos de sempre (`nuvens/{dia|noite}/{linha}/{coluna}.webp` e
`nuvens/indice.json`), então o app não muda. Nos blocos cobertos pelo GOES, dia e noite recebem a
mesma imagem, atualizada a cada 30 min; nos outros, o VIIRS a cada 3 h, como antes.

Uso: python nuvens/ao_vivo.py                  (processo permanente; envia ao R2)
     python nuvens/ao_vivo.py --uma-vez --saida X   (uma rodada, grava em disco, para testar)
"""
import argparse
import datetime as dt
import io
import json
import math
import os
import re
import signal
import sys
import time
import urllib.request
import warnings
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import gerar  # noqa: E402

LINHAS, COLUNAS, PX = gerar.LINHAS, gerar.COLUNAS, gerar.PX
GRAUS = gerar.GRAUS_POR_BLOCO
SATELITES = {  # longitude do ponto abaixo do satélite
    'GOES-East': -75.2,
    'GOES-West': -137.2,
}
URL_GEO = 'https://gibs.earthdata.nasa.gov/wmts/epsg4326/best/{sat}_ABI_Band13_Clean_Infrared/default/{hora}/2km/4/{linha}/{coluna}.png'
URL_PALETA = 'https://gibs.earthdata.nasa.gov/colormaps/v1.3/Clean_Longwave_Infrared_Window_Band.xml'
ANG_CHEIO, ANG_ZERO = 55.0, 68.0  # graus de distância do ponto abaixo do satélite
REDUCAO = 2  # referência de céu limpo a 512/2 = 256 px por bloco (~8 km); com 4 (~16 km) o litoral virava nuvem
ESQUECER = 0.1  # °C por atualização
MINIMO_REF = 3  # atualizações por hora do dia antes de usar a referência (3 dias de --preparar)
INTERVALO = 30 * 60
VIIRS_A_CADA = 3 * 3600

ESTADO = Path(os.environ.get('NUVENS_ESTADO', '/var/lib/termi/nuvens'))


def log(msg):
    print(msg, flush=True)


# ---------- geometria ----------

def centros(linha, coluna, n=PX):
    """Latitude e longitude dos centros dos pixels de um bloco (n × n)."""
    passo = GRAUS / n
    lat = 90 - linha * GRAUS - (np.arange(n) + 0.5) * passo
    lon = -180 + coluna * GRAUS + (np.arange(n) + 0.5) * passo
    return np.meshgrid(lat, lon, indexing='ij')


def angulo_central(lat, lon, sublon):
    """Distância (graus) até o ponto abaixo do satélite, na superfície."""
    c = np.cos(np.radians(lat)) * np.cos(np.radians(lon - sublon))
    return np.degrees(np.arccos(np.clip(c, -1, 1)))


def blocos_do_satelite(sublon):
    """Blocos com algum pixel a menos de ANG_ZERO graus do ponto abaixo do satélite."""
    out = []
    for l in range(LINHAS):
        for c in range(COLUNAS):
            la, lo = centros(l, c, 16)
            if angulo_central(la, lo, sublon).min() < ANG_ZERO:
                out.append((l, c))
    return out


# ---------- paleta: cor -> temperatura ----------

def carregar_paleta():
    arq = ESTADO / 'paleta-banda13.xml'
    if arq.exists():
        xml = arq.read_text()
    else:
        with urllib.request.urlopen(URL_PALETA, timeout=60) as r:
            xml = r.read().decode()
        ESTADO.mkdir(parents=True, exist_ok=True)
        arq.write_text(xml)
    cores, temps = [], []
    for rgb, valor in re.findall(r'<ColorMapEntry rgb="([^"]*)"[^>]*value="([^"]*)"', xml):
        lo, hi = re.match(r'[\[(]([^,]*),([^\])]*)', valor).groups()
        lo = float(lo) if lo not in ('-INF',) else float(hi) - 0.5
        hi = float(hi) if hi not in ('+INF', 'INF') else lo + 0.5
        cores.append([int(x) for x in rgb.split(',')])
        temps.append((lo + hi) / 2)
    return np.array(cores, dtype=np.float32), np.array(temps, dtype=np.float32)


def temperatura(img, paleta):
    """Imagem RGBA -> temperatura (°C) por pixel; NaN onde não há dado.
    Os blocos são reamostrados, então as cores nem sempre são exatas: usa a cor mais próxima."""
    cores, temps = paleta
    a = np.asarray(img.convert('RGBA'))
    codigo = (a[..., 0].astype(np.int32) << 16) | (a[..., 1].astype(np.int32) << 8) | a[..., 2]
    unicos, inv = np.unique(codigo.reshape(-1), return_inverse=True)
    rgb = np.stack([(unicos >> 16) & 255, (unicos >> 8) & 255, unicos & 255], axis=1).astype(np.float32)
    d = ((rgb[:, None, :] - cores[None, :, :]) ** 2).sum(-1)
    t = temps[d.argmin(1)][inv].reshape(a.shape[:2])
    # sem dado: transparente ou preto puro (fora do disco)
    t = np.where((a[..., 3] > 0) & (codigo != 0), t, np.nan)
    return t.astype(np.float32)


def baixar_geo(sat, hora, linha, coluna, paleta):
    url = URL_GEO.format(sat=sat, hora=hora, linha=linha, coluna=coluna)
    for tentativa in range(3):
        try:
            with urllib.request.urlopen(url, timeout=60) as r:
                return temperatura(Image.open(io.BytesIO(r.read())), paleta)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
        except Exception as e:  # rede: tenta de novo
            if tentativa == 2:
                log(f'falhou {sat} {hora} {linha}/{coluna}: {e}')
        time.sleep(2 * (tentativa + 1))
    return None


def hora_disponivel(sat, agora, linha, coluna):
    """Hora mais recente (múltipla de 10 min) que o GIBS já tem para este satélite."""
    t = agora.replace(second=0, microsecond=0)
    t -= dt.timedelta(minutes=t.minute % 10)
    for _ in range(12):  # até 2 h para trás
        hora = t.strftime('%Y-%m-%dT%H:%M:%SZ')
        url = URL_GEO.format(sat=sat, hora=hora, linha=linha, coluna=coluna)
        try:
            with urllib.request.urlopen(url, timeout=30) as r:
                if r.status == 200:
                    return hora
        except Exception:
            pass
        t -= dt.timedelta(minutes=10)
    return None


# ---------- estado ----------

class Referencia:
    """Temperatura de céu limpo por bloco, hora do dia e pixel (256 × 256, float16: ~3 MB por bloco)."""

    def __init__(self):
        self.ref = {}  # (linha, coluna) -> float16 [24, 128, 128]
        self.n = {}  # (linha, coluna) -> uint16 [24] atualizações por hora

    def carregar(self, arq):
        if not arq.exists():
            return
        z = np.load(arq)
        for k in z.files:
            if k.startswith('r_'):
                l, c = map(int, k[2:].split('_'))
                self.ref[(l, c)] = z[k]
                self.n[(l, c)] = z[f'n_{l}_{c}']

    def salvar(self, arq):
        arq.parent.mkdir(parents=True, exist_ok=True)
        tmp = arq.with_name(arq.name + '.tmp.npz')
        dados = {}
        for (l, c), r in self.ref.items():
            dados[f'r_{l}_{c}'] = r
            dados[f'n_{l}_{c}'] = self.n[(l, c)]
        np.savez_compressed(tmp, **dados)
        tmp.replace(arq)

    def atualizar(self, bloco, hora, temp, contar=True):
        """Atualiza a referência com o pixel mais quente de cada quadrado REDUCAO × REDUCAO."""
        n = PX // REDUCAO
        with np.errstate(invalid='ignore'), warnings.catch_warnings():
            warnings.simplefilter('ignore', RuntimeWarning)  # quadrados sem dado (fora do disco)
            quente = np.nanmax(temp.reshape(n, REDUCAO, n, REDUCAO), axis=(1, 3))
        if bloco not in self.ref:
            self.ref[bloco] = np.full((24, n, n), np.nan, dtype=np.float16)
            self.n[bloco] = np.zeros(24, dtype=np.uint16)
        r = self.ref[bloco][hora].astype(np.float32) - ESQUECER
        r = np.where(np.isnan(r), quente, np.fmax(r, quente))
        self.ref[bloco][hora] = r.astype(np.float16)
        if contar:
            self.n[bloco][hora] += 1

    def ceu_limpo(self, bloco, hora):
        """Referência em resolução cheia, ou None se ainda não há dias suficientes."""
        if bloco not in self.ref or self.n[bloco][hora] < MINIMO_REF:
            return None
        return np.kron(self.ref[bloco][hora].astype(np.float32), np.ones((REDUCAO, REDUCAO), dtype=np.float32))


def nuvem_geo(temp, ceu):
    """Temperatura (e céu limpo, se houver) -> nuvem 0..1."""
    frio = np.clip((-20.0 - temp) / 20.0, 0, 1)
    if ceu is None:
        base = np.clip((-5.0 - temp) / 25.0, 0, 1)
    else:
        base = np.clip((ceu - temp - 3.0) / 10.0, 0, 1)
    return np.nan_to_num(np.fmax(base, frio), nan=0.0)


# ---------- rodadas ----------

class Atualizador:
    def __init__(self, saida=None, paralelo=8):
        self.saida = saida
        self.paralelo = paralelo
        self.s3 = self.bucket = None
        if not saida:
            self.s3, self.bucket = gerar.cliente_r2(), os.environ['R2_BUCKET']
        self.paleta = carregar_paleta()
        self.referencia = Referencia()
        self.referencia.carregar(ESTADO / 'ceu-limpo.npz')
        self.viirs = {}  # (linha, coluna) -> {'dia': uint8, 'noite': uint8}
        self.viirs_em = 0
        self.cobertos = {sat: blocos_do_satelite(lon) for sat, lon in SATELITES.items()}
        self.blocos_geo = sorted(set().union(*self.cobertos.values()))
        self.blocos_geo_set = set(self.blocos_geo)
        self.ultimo = {'geo': None, 'viirs': None}
        log(f'nuvens ao vivo: {len(self.blocos_geo)} blocos com GOES '
            f'({", ".join(f"{s}: {len(v)}" for s, v in self.cobertos.items())})')

    def gravar(self, chave, corpo, tipo, cache):
        if self.saida:
            p = Path(self.saida) / chave
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(corpo)
        else:
            self.s3.put_object(Bucket=self.bucket, Key=chave, Body=corpo, ContentType=tipo, CacheControl=cache)

    def rodada_viirs(self, agora):
        """Baixa a máscara do VIIRS de todos os blocos e envia os que o GOES não cobre."""
        hoje = agora.date()
        ontem = hoje - dt.timedelta(days=1)
        t0 = time.time()
        enviados = falhas = 0

        def um(b):
            nonlocal enviados, falhas
            r = gerar.passagens_do_bloco(b[0], b[1], hoje, ontem)
            if r is None:
                falhas += 1
                return
            self.viirs[b] = {'dia': r['dia'], 'noite': r['noite']}
            if b not in self.blocos_geo_set:
                for nome in ('dia', 'noite'):
                    self.gravar(f'nuvens/{nome}/{b[0]}/{b[1]}.webp', gerar.webp_cinza(r[nome]), 'image/webp', gerar.CACHE_BLOCO)
                    enviados += 1

        with ThreadPoolExecutor(self.paralelo) as ex:
            list(ex.map(um, [(l, c) for l in range(LINHAS) for c in range(COLUNAS)]))
        self.viirs_em = time.time()
        self.ultimo['viirs'] = agora.isoformat(timespec='seconds')
        log(f'VIIRS: {enviados} arquivos fora do GOES, {falhas} blocos sem dado, {time.time() - t0:.0f} s')

    def rodada_geo(self, agora):
        """Baixa o GOES mais recente, atualiza o céu limpo e envia os blocos cobertos."""
        t0 = time.time()
        horas = {}
        for sat, blocos in self.cobertos.items():
            meio = blocos[len(blocos) // 2]
            horas[sat] = hora_disponivel(sat, agora, *meio)
        if not any(horas.values()):
            log('GOES: nenhuma imagem recente no GIBS; fica a rodada anterior')
            return False
        hora_do_dia = {sat: int(h[11:13]) for sat, h in horas.items() if h}
        contagem = {'enviados': 0, 'sem_dado': 0, 'com_referencia': 0}

        def um(b):
            temps = {}
            for sat in SATELITES:
                if b in self.cobertos[sat] and horas.get(sat):
                    t = baixar_geo(sat, horas[sat], b[0], b[1], self.paleta)
                    if t is not None:
                        temps[sat] = t
                        # bloco visto pelos dois satélites: conta uma atualização só
                        self.referencia.atualizar(b, hora_do_dia[sat], t, contar=len(temps) == 1)
            if not temps:
                contagem['sem_dado'] += 1
                return
            # por pixel, o satélite que vê de mais perto (menor ângulo); calculado na hora, para não
            # guardar 2 MB de ângulos por bloco
            la, lo = centros(*b)
            nuvem = np.zeros((PX, PX), dtype=np.float32)
            melhor_ang = np.full((PX, PX), 999.0, dtype=np.float32)
            valido = np.zeros((PX, PX), dtype=bool)
            usou_ref = False
            for sat, t in temps.items():
                ang = angulo_central(la, lo, SATELITES[sat]).astype(np.float32)
                ceu = self.referencia.ceu_limpo(b, hora_do_dia[sat])
                usou_ref = usou_ref or ceu is not None
                n = nuvem_geo(t, ceu)
                usar = (~np.isnan(t)) & (ang < melhor_ang)
                nuvem = np.where(usar, n, nuvem)
                melhor_ang = np.where(usar, ang, melhor_ang)
                valido |= ~np.isnan(t)
            if usou_ref:
                contagem['com_referencia'] += 1
            peso = np.clip((ANG_ZERO - melhor_ang) / (ANG_ZERO - ANG_CHEIO), 0, 1)
            w = np.where(valido, peso, 0.0).astype(np.float32)
            viirs = self.viirs.get(b)
            for nome in ('dia', 'noite'):
                base = viirs[nome].astype(np.float32) / 255 if viirs else np.zeros_like(nuvem)
                final = np.clip(w * nuvem + (1 - w) * base, 0, 1)
                self.gravar(f'nuvens/{nome}/{b[0]}/{b[1]}.webp', gerar.webp_cinza((final * 255).astype(np.uint8)), 'image/webp', gerar.CACHE_BLOCO)
            contagem['enviados'] += 2

        with ThreadPoolExecutor(self.paralelo) as ex:
            list(ex.map(um, self.blocos_geo))
        self.ultimo['geo'] = {s: h for s, h in horas.items() if h}
        log(f'GOES {", ".join(f"{s} {h[11:16]}" for s, h in horas.items() if h)} UTC: '
            f'{contagem["enviados"]} arquivos, {contagem["com_referencia"]}/{len(self.blocos_geo)} blocos já com céu limpo de referência, '
            f'{contagem["sem_dado"]} sem dado, {time.time() - t0:.0f} s')
        return True

    def preparar(self, dias, agora, blocos=None):
        """Monta o céu limpo de referência com as imagens de hora em hora dos últimos `dias`."""
        alvo = blocos or self.blocos_geo
        t0 = time.time()
        fim = agora.replace(minute=0, second=0, microsecond=0) - dt.timedelta(hours=1)
        horas = [fim - dt.timedelta(hours=h) for h in range(dias * 24)][::-1]
        tarefas = [(h, b) for h in horas for b in alvo]

        def um(tarefa):
            h, b = tarefa
            hora = h.strftime('%Y-%m-%dT%H:%M:%SZ')
            primeiro = True
            for sat in SATELITES:
                if b in self.cobertos[sat]:
                    t = baixar_geo(sat, hora, b[0], b[1], self.paleta)
                    if t is not None:
                        self.referencia.atualizar(b, h.hour, t, contar=primeiro)
                        primeiro = False

        # em ordem de tempo, uma hora por vez (o esquecimento depende da ordem)
        for i in range(0, len(tarefas), len(alvo)):
            with ThreadPoolExecutor(self.paralelo) as ex:
                list(ex.map(um, tarefas[i:i + len(alvo)]))
            if (i // len(alvo)) % 12 == 11:
                self.referencia.salvar(ESTADO / 'ceu-limpo.npz')
                log(f'preparar: {i // len(alvo) + 1}/{len(horas)} horas, {time.time() - t0:.0f} s')
        self.referencia.salvar(ESTADO / 'ceu-limpo.npz')
        log(f'preparar: referência de {dias} dias pronta em {time.time() - t0:.0f} s')

    def indice(self, agora):
        corpo = {
            'versao': agora.strftime('%Y%m%dT%H%MZ'),
            'geradoEm': agora.isoformat(timespec='seconds'),
            'fonte': 'NASA GIBS · GOES-East/West ABI banda 13 (NOAA) e VIIRS NOAA-20 Clear Sky Confidence',
            'geoestacionario': self.ultimo['geo'],
            'viirs': self.ultimo['viirs'],
            'nivel': gerar.NIVEL,
            'grausPorBloco': GRAUS,
            'pixels': PX,
            'linhas': LINHAS,
            'colunas': COLUNAS,
            'passagens': ['dia', 'noite'],
        }
        self.gravar('nuvens/indice.json', json.dumps(corpo).encode(), 'application/json', gerar.CACHE_INDICE)

    def rodada(self):
        agora = dt.datetime.now(dt.timezone.utc)
        if not self.viirs or time.time() - self.viirs_em >= VIIRS_A_CADA:
            self.rodada_viirs(agora)
        if self.rodada_geo(agora) or self.ultimo['viirs'] == agora.isoformat(timespec='seconds'):
            self.indice(agora)
        self.referencia.salvar(ESTADO / 'ceu-limpo.npz')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--saida', help='grava em disco em vez de enviar ao R2')
    ap.add_argument('--uma-vez', action='store_true', help='faz uma rodada e sai')
    ap.add_argument('--paralelo', type=int, default=4)
    ap.add_argument('--preparar', type=int, metavar='DIAS', help='monta o céu limpo de referência com os últimos DIAS e sai')
    ap.add_argument('--blocos', help='só estes blocos, para testar: "linha/coluna,linha/coluna"')
    a = ap.parse_args()

    at = Atualizador(a.saida, a.paralelo)
    if a.blocos:
        so = [tuple(map(int, x.split('/'))) for x in a.blocos.split(',')]
        at.blocos_geo = [b for b in at.blocos_geo if b in so]
        at.blocos_geo_set = set(at.blocos_geo)
    if a.preparar:
        at.preparar(a.preparar, dt.datetime.now(dt.timezone.utc))
        return
    # Primeira vez na VM, sem referência guardada: atualiza o VIIRS (o mundo inteiro fica com nuvens
    # recentes) e monta a referência de 3 dias antes de começar (~1 h na VM).
    if not (ESTADO / 'ceu-limpo.npz').exists() and not a.uma_vez:
        at.rodada_viirs(dt.datetime.now(dt.timezone.utc))
        at.indice(dt.datetime.now(dt.timezone.utc))
        at.preparar(3, dt.datetime.now(dt.timezone.utc))
    parar = {'sim': False}

    def sair(*_):
        parar['sim'] = True
        log('nuvens ao vivo: encerrando depois da rodada em andamento')

    signal.signal(signal.SIGTERM, sair)
    signal.signal(signal.SIGINT, sair)
    while not parar['sim']:
        t0 = time.time()
        try:
            at.rodada()
        except Exception as e:  # uma rodada que falha não derruba o processo
            log(f'rodada falhou: {e!r}')
        if a.uma_vez:
            break
        # próxima rodada aos :07 e :37 (o GIBS publica com ~25 min de atraso)
        agora = time.time()
        proxima = math.floor((agora - 7 * 60) / INTERVALO) * INTERVALO + INTERVALO + 7 * 60
        log(f'rodada em {agora - t0:.0f} s; próxima às {dt.datetime.fromtimestamp(proxima, dt.timezone.utc):%H:%M} UTC')
        while not parar['sim'] and time.time() < proxima:
            time.sleep(min(10, proxima - time.time()))


if __name__ == '__main__':
    main()
