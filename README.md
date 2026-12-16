# KMOverlay Translate

Extensão de navegador que traduz o texto das imagens (balões de HQ, mangá e webtoon) e o texto das páginas sem tirar nada do lugar: a tradução fica em cima do balão original e os links, o negrito e o restante da formatação da página são mantidos.

O processamento pesado (leitura do texto das imagens e tradução) roda num servidor local em Python. Nenhuma imagem ou texto sai do seu computador.

> Projeto pessoal, em desenvolvimento. O plano completo e o andamento estão em [docs/plano-implementacao.md](docs/plano-implementacao.md).

## O que já funciona

- **Imagens:** lê o texto dos balões em inglês com o RapidOCR, traduz com um modelo local do Ollama e desenha a tradução por cima da imagem. Funciona em páginas de HQ e em tiras longas de webtoon, inclusive com imagens carregadas em endereços `blob:`.
- **Texto das páginas:** traduz o texto mantendo links e formatação. Detecta o idioma de cada trecho e pula o que já está no idioma de destino.
- **Ordem:** traduz primeiro o que está na tela e depois o que vem a seguir.
- **Alternar:** mostra o original ou a tradução com um clique ou com Alt+T.
- **Cache:** guarda as traduções no navegador (IndexedDB) e no disco do servidor, para não traduzir a mesma página duas vezes.
- **Navegadores:** Firefox no PC, onde foi testada. O build do Chrome é gerado, mas ainda não foi testado.

Ainda não traduz: `<canvas>`, imagens de fundo de CSS, SVG, iframes, outros idiomas de origem nas imagens (japonês, coreano, chinês e outros) e captura da aba inteira.

## Como funciona

```
página ──> content script ──> background da extensão ──> servidor local (127.0.0.1:8000)
                                                            ├─ RapidOCR: lê o texto das imagens
                                                            ├─ Ollama: traduz
                                                            └─ Pillow: apaga o texto original e escreve a tradução
```

- Só o background da extensão fala com o servidor.
- Todo pedido leva um token de acesso.
- O servidor escuta só em `127.0.0.1` por padrão.

## Requisitos

- Python 3.12 ou 3.13, gerenciado com [uv](https://docs.astral.sh/uv/). O `uv` baixa o Python se for preciso.
- Node.js 22 e npm.
- [Ollama](https://ollama.com) com um modelo de tradução. O padrão é `gemma3:4b`.
- Firefox ou Chrome.

Referência de hardware usada nos testes: RTX 3050 Laptop (6 GB de VRAM) e 16 GB de RAM.

## Instalação

### 1. Servidor

```bash
cd server
uv sync                      # instala as dependências
cp .env.example .env         # cria o arquivo de configuração
```

Gere um token e cole em `KMOVERLAY_TOKEN`, no `.env`:

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Baixe o modelo de tradução e suba o servidor:

```bash
ollama pull gemma3:4b
uv run kmoverlay serve       # http://127.0.0.1:8000
```

### 2. Extensão

```bash
cd extension
npm install
npm run build:firefox        # Firefox → .output/firefox-mv3
npm run build                # Chrome  → .output/chrome-mv3
```

Carregue a extensão no navegador:

- **Firefox:** abra `about:debugging#/runtime/this-firefox`, clique em "Carregar extensão temporária" e escolha o `manifest.json` da pasta gerada. A extensão some quando o Firefox fecha; para instalar de vez, o Firefox exige um XPI assinado.
- **Chrome:** abra `chrome://extensions`, ligue o "Modo do desenvolvedor", clique em "Carregar sem compactação" e escolha a pasta gerada.

### 3. Configuração

1. Abra as opções da extensão (engrenagem no popup) e cole o mesmo token do `.env` em "Token de acesso".
2. Clique em "Testar conexão". O estado deve mudar para "Conectado".
3. Num site de HQ, abra o popup e ligue "Ativo neste site". Na primeira vez, o navegador pede acesso aos sites, porque as imagens costumam vir de outros domínios.
4. A tradução de texto vem desligada. Ligue o switch "Texto" no popup para usar.

## Uso

| Ação | Como |
|---|---|
| Ligar ou desligar no site atual | Popup ou Alt+Shift+K |
| Alternar original e tradução | Botão no popup, controles sobre a imagem ou Alt+T |
| Tentar de novo uma imagem que falhou | "Tentar de novo" sobre a imagem |
| Trocar os idiomas | Popup ("De" por site, "Para" global) ou página de opções |

### Traduzir uma imagem pela linha de comando

Não precisa do servidor nem da extensão:

```bash
cd server
uv run kmoverlay translate pagina.png -o traduzida.png
uv run kmoverlay translate pagina.png -o teste.png --translator none   # mantém o texto original
```

## Configuração do servidor

Todas as opções ficam no `server/.env`. Os valores padrão estão no [.env.example](server/.env.example).

| Variável | Para que serve |
|---|---|
| `KMOVERLAY_TOKEN` | Token compartilhado com a extensão (mínimo de 16 caracteres). |
| `KMOVERLAY_HOST` / `KMOVERLAY_PORT` | Endereço e porta. O padrão é `127.0.0.1:8000`. |
| `KMOVERLAY_ALLOWED_HOSTS` | Nomes extras aceitos no cabeçalho `Host`, para acessar pela rede. |
| `KMOVERLAY_PIPELINE` | `translate` (OCR + Ollama) ou `demo` (só marca as imagens, sem modelos). |
| `KMOVERLAY_OLLAMA_URL` / `KMOVERLAY_OLLAMA_MODEL` | Servidor e modelo do Ollama. |
| `KMOVERLAY_OLLAMA_KEEP_ALIVE` | Por quanto tempo o modelo fica na memória depois do último pedido. |
| `KMOVERLAY_CACHE_DIR` / `KMOVERLAY_CACHE_MAX_MB` | Pasta e tamanho máximo do cache em disco (padrão: `~/.cache/kmoverlay-translate`, 1 GB). |

O servidor também tem um leitor de demonstração em `http://127.0.0.1:8000/demo`, com páginas sintéticas para testar a extensão. Com `KMOVERLAY_PIPELINE=demo`, ele funciona sem o Ollama.

## Desenvolvimento

### Extensão (`extension/`)

```bash
npm run dev              # Chrome, recompila a cada mudança → .output/chrome-mv3-dev
npm run dev:firefox      # Firefox → .output/firefox-mv3-dev
npm test                 # testes (Vitest + happy-dom)
npm run typecheck        # checagem de tipos
npm run icons            # regenera os ícones PNG a partir de assets/icon.svg (precisa de rsvg-convert)
```

O modo de desenvolvimento não abre o navegador: carregue a pasta `-dev` como extensão temporária, como na instalação.

### Servidor (`server/`)

```bash
uv run pytest                              # testes
uv run ruff check src tests benchmarks     # lint
uv run ruff format src tests benchmarks    # formatação
uv run python benchmarks/compare_translators.py --models gemma3:4b qwen3:4b   # compara modelos do Ollama
```

Os resultados do benchmark estão em [docs/benchmark-fase-0.md](docs/benchmark-fase-0.md).

### Estrutura

```
extension/
  entrypoints/   background, popup, opções e content script
  components/    controles e componentes de página (shadow DOM)
  utils/         configurações, mensagens, cliente do servidor, helpers de DOM
  assets/        tokens visuais, fontes embutidas e ícone
  tests/
server/
  src/kmoverlay_server/   API, pipelines, leitor de demonstração e CLI
  tests/
  benchmarks/
docs/            plano de implementação e resultados do benchmark
```

As regras para quem contribui (inclusive assistentes de IA) estão no [AGENTS.md](AGENTS.md).

## Privacidade

- Imagens e textos vão só para o servidor local configurado.
- O token fica em `storage.local` da extensão e no `.env` do servidor, que não vai para o git.
- A extensão só roda nos sites que você ligar.
- Os textos lidos das páginas não aparecem nos logs.

## Licença

[GPL-3.0](LICENSE). As fontes Inter e Space Grotesk, embutidas na extensão, usam a licença SIL Open Font License; os textos estão em `extension/public/fonts/`.
