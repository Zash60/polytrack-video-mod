# Vídeo Frame a Frame — mod PML v1.0.8

Gera vídeo de um replay do PolyTrack **0.6.3** com fps exato (30/60),
independente da velocidade de renderização do aparelho: o mod congela o
relógio do jogo, avança a reprodução (Watch) em passos fixos de
`1000/fps` ms, captura o canvas a cada passo, desenha o overlay
(timer congelando no tempo final, input viewer com direção %/ACCEL/
BRAKE, km/h e delta vs ghost) e codifica com WebCodecs + muxer próprio
(MP4/H.264 se suportado, senão WebM/VP8/VP9; sem WebCodecs, cai p/
MediaRecorder e avisa que o fps pode não ser exato).

**Nada é enviado ao leaderboard** (uploads do jogo bloqueados enquanto o
mod está carregado). **Com áudio real do jogo (engine, skid, colisão…), gravado em **passada separada em tempo real** (two-pass v1.0.8: replay toca 1x com tap contínuo no AudioContext, ancorado no timer do Watch com taxa de playback medida; depois o vídeo gera frame a frame silencioso e muxa). WebAudio não pode ser frame-steppado (ccapture.js) e suspend/resume no Android descarta áudio — por isso duas passadas. Normalizado sem compressor (ganho p/ mean ~-20dB + limiter teto -1,9dB). Painel mostra âncora, offset, taxa, cobertura % e buracos reparados.
Sem intro/tela final: o vídeo começa no replay e termina ~0,25s depois
do finish, com o timer congelado no tempo preciso.

## Instalar no PML

Import pela URL base do repositório (quando publicado):

```
https://cdn.jsdelivr.net/gh/Zash60/polytrack-video-mod@main
```

## Uso

1. **Abra a pista no jogo** até a tela da leaderboard (o mod injeta os
   replays como opponents nessa tela; sem isso ele avisa).
2. Toque no botão **VID** (canto superior esquerdo).
3. Cole o **replay principal** (BF) e o tempo em segundos (ex.: `20.380`).
   Sem tempo, o mod mede na física se o sim já tiver sido capturado
   (abrir a pista/Play uma vez).
4. Opcional: cole um **segundo replay (ghost, ex.: WR)** + tempo. Os dois
   entram no Watch (botão *Switch car* do jogo troca a câmera) e o
   overlay mostra o **delta** do principal vs ghost.
5. Escolha **fps** (30/60) e **resolução** (360p–1080p) e toque
   **▶ Gerar vídeo**. Progresso mostra frames e ms/frame.
6. No fim, salve o vídeo. O botão principal depende do aparelho:
   **Salvar / Compartilhar** (share sheet) se houver; senão **Salvar
   vídeo no aparelho** se o plugin Filesystem do Capacitor existir;
   senão **⬆ Enviar e pegar link** — no PML Android compartilhar
   arquivo e download de blob não funcionam, então o vídeo sobe (só
   quando você toca) p/ tmpfiles.org, link não listado que apaga em
   48h; copie o link, abra no Chrome e baixe. Fallbacks: **Abrir
   vídeo** e **Baixar direto**. O vídeo fica em memória até gerar
   outro — se fechar o jogo, some e precisa gerar de novo.

Durante a geração o jogo fica "congelado" andando frame a frame — é
normal demorar mais que o tempo real em aparelho fraco. Não feche a aba.
Cancelar devolve o controle do jogo.

## Como funciona

- **Relógio virtual**: hooks estruturais (sem token minificado) em
  `requestAnimationFrame`/`performance.now`/`Date.now` da main thread e
  um snippet prependido no blob do simulation worker realtime
  (mensagem interna 998: freeze/advance/resume). O loop do jogo
  (three.js, `dt` = timestamp do rAF) anda exatamente `1000/fps` ms por
  frame de vídeo; a física é 1000Hz e o playback do Watch interpola os
  estados pré-carregados.
- **Captura**: `drawImage` do canvas `#screen` (só a cena 3D, sem HUD
  do jogo) síncrono logo após o render, composto em canvas 2D com o
  overlay. Se vier preto (sem `preserveDrawingBuffer`), o mod liga um
  modo de compatibilidade e pede p/ recarregar o jogo uma vez.
- **Overlay medido na física**: um worker próprio não-realtime roda o
  replay (mesmo protocolo do TAS+BF: Init capturado + CreateCar +
  StartCar) p/ finish exato, km/h, steering, inputs e trajetória do
  delta. Se a medição falhar, overlay cai p/ timer + inputs do replay.
- **Replay na leaderboard**: mixins em `nl` (tela da leaderboard) e
  `wf.prototype.getRecordings`, **sem token textual fixo** (v1.0.1): o
  mod lê a assinatura real da função no bundle carregado e injeta no
  início do corpo, então funciona no bundle web e no Android (que
  formata/renomeia parâmetros diferente — o token literal da v1.0.0
  falhava no celular). Variáveis injetadas têm prefixo `__vm` p/ não
  colidir com o *replayviewer* se os dois mods estiverem juntos.
- Não usar junto com o speed do TAS+BF durante a geração (os dois
  mexem no relógio do worker).

## Limitações

- Áudio: tap no `AudioContext` do jogo (master reroteado p/ um
  `AudioWorklet`); na geração o contexto fica suspenso e é liberado
  exatamente `1000/fps` ms por frame de vídeo, então o PCM sai
  sincronizado mesmo gerando mais lento que tempo real, e os
  alto-falantes ficam mudos durante a geração. Trilha AAC no MP4 /
  Opus no WebM (WebCodecs); sem AAC nativo (nem todo Android/WebView
  tem), MP3 embutido (lamejs, LGPL-3.0) no MP4 — nunca PCM/sowt, que
  o Android recusa (v1.0.2 abria preto 0:00 no celular). O MP4 sai
  faststart (moov antes do mdat) com chunks de áudio/vídeo
  intercalados, como o Android exige. O painel mostra diagnóstico
  (VideoEncoder/AudioEncoder/compartilhar e, no fim, formato/codecs/
  tamanho) p/ print em caso de erro. Se o bundle não expuser áudio capturável
  ou a captura vier muda, o mod avisa e gera sem trilha. No fallback
  MediaRecorder (sem WebCodecs) o vídeo sai sem áudio.
- Resolução de saída acima da tela/canvas do jogo é upscale (qualidade
  limitada pelo canvas; em celular, 720p costuma ser o ponto ideal).
- Ghost: os dois carros aparecem no Watch e a câmera segue um deles
  (troca no *Switch car*); o delta do overlay é calculado das
  trajetórias na física, independente da câmera.
- Só PolyTrack 0.6.3.

## Estrutura

```
manifest.json       latest 0.6.3 -> 1.0.3
1.0.3/main.mod.js   o mod inteiro (sem dependências em runtime; lamejs embutido)
1.0.3/version.json
teste.mp4           vídeo de teste gerado headless (trecho 14–17s, 60fps, 540p)
frame_prova.png     frame do vídeo de teste
test/               scripts/inputs do teste (não vai p/ o repo do mod)
```
