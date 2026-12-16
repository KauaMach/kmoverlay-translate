<div align="center">

<img src="extension/assets/icon.svg" alt="" width="88">

# KMOverlay Translate

**Traduz balões de HQ, mangá e webtoon e o texto das páginas, no lugar, sem mudar o layout.**<br>
Tudo roda no seu computador: um servidor local lê e traduz, e a extensão desenha a tradução por cima.

![Licença GPL-3.0](https://img.shields.io/badge/licen%C3%A7a-GPL--3.0-blue)
![Firefox](https://img.shields.io/badge/Firefox-testado-orange?logo=firefoxbrowser&logoColor=white)
![Chrome](https://img.shields.io/badge/Chrome-n%C3%A3o%20testado-lightgrey?logo=googlechrome&logoColor=white)
![Python 3.12](https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-WXT-3178C6?logo=typescript&logoColor=white)

<img src="docs/images/alternar.gif" alt="Página de HQ alternando entre o original em inglês e a tradução em português" width="640">

<sub>Alternando entre o original e a tradução com <kbd>Alt</kbd>+<kbd>T</kbd>, no leitor de demonstração do próprio projeto.</sub>

</div>

---

**Sumário:**
[Funcionando](#veja-funcionando) ·
[Como funciona](#como-funciona) ·
[Instalação](#instalação) ·
[Uso](#uso) ·
[Problemas comuns](#problemas-comuns) ·
[Configuração do servidor](#configuração-do-servidor) ·
[Desenvolvimento](#desenvolvimento) ·
[Privacidade](#privacidade)

> [!NOTE]
> Projeto pessoal, em desenvolvimento. O plano completo e o andamento estão em [docs/plano-implementacao.md](docs/plano-implementacao.md).

## Veja funcionando

Os prints abaixo foram tirados da extensão rodando de verdade (Firefox, servidor local com RapidOCR e `gemma3:4b` no Ollama). As páginas são o leitor de demonstração do servidor e uma página de exemplo, ambas com conteúdo sintético.

### Balões de HQ

| Original | Traduzido |
|:---:|:---:|
| ![Página de HQ com balões em inglês](docs/images/balao-original.png) | ![A mesma página com os balões em português](docs/images/balao-traduzido.png) |

O texto original é apagado e a tradução é escrita no mesmo balão, centralizada e com fonte de HQ. A extensão só recebe os recortes que mudaram, não a página inteira.

<details>
<summary><b>Estados da imagem</b>: traduzindo e controles</summary>

<br>

| Enquanto traduz | Ao passar o mouse |
|:---:|:---:|
| <img src="docs/images/balao-traduzindo.png" alt="Indicador Traduzindo no topo da imagem" width="420"> | <img src="docs/images/controles-imagem.png" alt="Controles Tradução, Original e Alt+T sobre a imagem" width="340"> |

- **Traduzindo…:** aparece no topo da imagem, sem cobrir os balões.
- **Controles:** Tradução/Original aparecem só ao passar o mouse ou com o foco do teclado.
- **Falhou:** se algo der errado, a imagem mostra "Tentar de novo".
- A fatia que está na tela vai primeiro; as próximas são preparadas antes de você chegar nelas.

</details>

### Texto das páginas

| Original | Traduzido |
|:---:|:---:|
| ![Artigo em inglês com links, negrito, lista e citação](docs/images/texto-original.png) | ![O mesmo artigo em português, com a formatação mantida](docs/images/texto-traduzido.png) |

Links, **negrito**, *itálico*, listas, citações e `código` continuam no lugar. O menu também é traduzido. O que já está no idioma de destino é pulado, e cada trecho tem o idioma detectado separadamente.

### Popup e opções

| Conectado | Servidor desligado |
|:---:|:---:|
| <img src="docs/images/popup-conectado.png" alt="Popup conectado com o site ativo, idiomas e progresso do capítulo" width="300"> | <img src="docs/images/popup-offline.png" alt="Popup offline com o comando para iniciar o servidor" width="300"> |

<details>
<summary><b>Página de opções</b>: servidor, idiomas, sites, tradução, atalhos e cache</summary>

<br>

<img src="docs/images/opcoes.png" alt="Página de opções completa" width="720">

As alterações são salvas automaticamente. O token fica mascarado até você clicar em "Mostrar".

</details>

## Como funciona

```mermaid
sequenceDiagram
    participant P as Página
    participant C as Content script
    participant B as Background
    participant S as Servidor local
    participant O as Ollama
    P->>C: imagem ou texto aparece perto da tela
    C->>B: pede a tradução
    B->>B: procura no cache do navegador
    B->>S: envia a imagem ou o texto (com token)
    S->>S: RapidOCR lê o texto da imagem
    S->>O: traduz
    O-->>S: tradução
    S-->>B: recortes traduzidos ou textos
    B-->>C: resultado
    C->>P: desenha por cima (imagens) ou troca o texto (páginas)
```

- Só o background da extensão fala com o servidor, sempre com o token de acesso.
- O servidor escuta só em `127.0.0.1` por padrão e guarda o cache em disco (`~/.cache/kmoverlay-translate`).
- O navegador guarda as imagens já traduzidas no IndexedDB, então elas aparecem na hora mesmo com o servidor desligado.

### O que já funciona e o que falta

| Recurso | Situação |
|---|---|
| Balões em inglês (HQ, mangá traduzido, webtoon em tiras longas) | ✅ |
| Imagens em endereços `blob:` e com `object-fit` | ✅ |
| Texto das páginas, mantendo a formatação | ✅ |
| Firefox no PC | ✅ testado |
| Chrome | ⚠️ gera o build, ainda não testado |
| `<canvas>`, imagens de fundo de CSS, SVG e iframes | ❌ ainda não |
| Japonês, coreano, chinês, espanhol e russo nas imagens | ❌ planejado (Fase 5) |
| Captura da aba inteira (modo "Lens") | ❌ planejado (Fase 8) |

## Instalação

Você vai precisar de:

- **Python 3.12 ou 3.13**, gerenciado com o [uv](https://docs.astral.sh/uv/). O `uv` baixa o Python se for preciso.
- **Node.js 22** e npm.
- **[Ollama](https://ollama.com)** com um modelo de tradução. O padrão é `gemma3:4b`.
- **Firefox** ou Chrome.

Referência de hardware dos testes: RTX 3050 Laptop (6 GB de VRAM) e 16 GB de RAM.

### Passo 1: servidor

```bash
cd server
uv sync                      # instala as dependências
cp .env.example .env         # cria o arquivo de configuração
```

Gere um token e cole em `KMOVERLAY_TOKEN`, no `.env`:

```bash
python -c "import secrets; print(secrets.token_urlsafe(32))"
```

Baixe o modelo e suba o servidor:

```bash
ollama pull gemma3:4b
uv run kmoverlay serve       # http://127.0.0.1:8000
```

### Passo 2: extensão

```bash
cd extension
npm install
npm run build:firefox        # Firefox → .output/firefox-mv3
npm run build                # Chrome  → .output/chrome-mv3
```

<details>
<summary><b>Carregar no Firefox</b></summary>

1. Abra `about:debugging#/runtime/this-firefox`.
2. Clique em **Carregar extensão temporária…**.
3. Escolha o `manifest.json` dentro de `extension/.output/firefox-mv3`.

A extensão some quando o Firefox fecha. Para instalar de vez, o Firefox exige um XPI assinado.

</details>

<details>
<summary><b>Carregar no Chrome</b></summary>

1. Abra `chrome://extensions`.
2. Ligue o **Modo do desenvolvedor** (canto superior direito).
3. Clique em **Carregar sem compactação** e escolha a pasta `extension/.output/chrome-mv3`.

</details>

### Passo 3: conectar

1. Abra as opções da extensão (engrenagem no popup) e cole o mesmo token do `.env` em **Token de acesso**.
2. Clique em **Testar conexão**. O estado deve mudar para **Conectado**:

   <img src="docs/images/opcoes-servidor.png" alt="Seção Servidor das opções com o estado Conectado" width="560">

3. Num site de HQ, abra o popup e ligue **Ativo neste site**. Na primeira vez, clique em **Permitir acesso**: as imagens costumam vir de outros domínios.
4. A tradução de texto vem desligada. Ligue **Texto da página** no popup para usar.

> [!TIP]
> Para testar sem um site de verdade, abra `http://127.0.0.1:8000/demo` (o leitor de demonstração dos prints acima) e ligue a extensão nele.

## Uso

| Ação | Como |
|---|---|
| Ligar ou desligar no site atual | Popup ou <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd> |
| Alternar original e tradução | Botão no popup, controles sobre a imagem ou <kbd>Alt</kbd>+<kbd>T</kbd> |
| Tentar de novo uma imagem que falhou | **Tentar de novo** sobre a imagem |
| Trocar os idiomas | Popup ("De" por site, "Para" vale para todos) ou opções |
| Mudar os atalhos | Opções → Atalhos → link para as configurações do navegador |

<details>
<summary><b>Traduzir uma imagem pela linha de comando</b> (sem servidor nem extensão)</summary>

<br>

```bash
cd server
uv run kmoverlay translate pagina.png -o traduzida.png
uv run kmoverlay translate pagina.png -o teste.png --translator none   # mantém o texto original
```

Opções: `--source`, `--target`, `--direction` (`ltr` ou `rtl`), `--ollama-url` e `--ollama-model`. Veja todas com `uv run kmoverlay translate --help`.

</details>

## Problemas comuns

<details>
<summary><b>O popup mostra "Offline" / "Servidor não encontrado"</b></summary>

<br>

O servidor não está rodando ou o endereço nas opções está errado. Rode `uv run kmoverlay serve` dentro de `server/` e clique em **Tentar de novo**. As páginas já traduzidas continuam aparecendo pelo cache do navegador.

</details>

<details>
<summary><b>"Token recusado" ou "Acesso não autorizado"</b></summary>

<br>

O token das opções não é igual ao `KMOVERLAY_TOKEN` do `server/.env`. Copie de novo e clique em **Testar conexão**. Se mudou o `.env`, reinicie o servidor.

</details>

<details>
<summary><b>"Falta acesso às imagens" no popup</b></summary>

<br>

O navegador ainda não deu à extensão acesso aos outros domínios de onde as imagens vêm. Clique em **Permitir acesso** e aceite o pedido do navegador.

</details>

<details>
<summary><b>A primeira página demora</b></summary>

<br>

Na primeira tradução, o Ollama carrega o modelo na memória, o que pode levar alguns segundos. As páginas seguintes são mais rápidas, e as que já foram traduzidas vêm do cache. Para o modelo ficar carregado por mais tempo, aumente `KMOVERLAY_OLLAMA_KEEP_ALIVE`.

</details>

<details>
<summary><b>O texto da página não é traduzido</b></summary>

<br>

- Confira se **Texto da página** está ligado no popup para aquele site.
- Textos que já estão no idioma de destino são pulados de propósito.
- Campos de formulário, código e trechos marcados com `translate="no"` não são traduzidos.

</details>

## Configuração do servidor

Todas as opções ficam no `server/.env`. Os valores padrão estão no [.env.example](server/.env.example).

<details>
<summary><b>Ver todas as variáveis</b></summary>

<br>

| Variável | Para que serve |
|---|---|
| `KMOVERLAY_TOKEN` | Token compartilhado com a extensão (mínimo de 16 caracteres). |
| `KMOVERLAY_HOST` / `KMOVERLAY_PORT` | Endereço e porta. O padrão é `127.0.0.1:8000`. |
| `KMOVERLAY_ALLOWED_HOSTS` | Nomes extras aceitos no cabeçalho `Host`, para acessar pela rede (ex.: celular). |
| `KMOVERLAY_PIPELINE` | `translate` (OCR + Ollama) ou `demo` (só marca as imagens, sem modelos). |
| `KMOVERLAY_OLLAMA_URL` / `KMOVERLAY_OLLAMA_MODEL` | Servidor e modelo do Ollama. |
| `KMOVERLAY_OLLAMA_KEEP_ALIVE` | Por quanto tempo o modelo fica na memória depois do último pedido. |
| `KMOVERLAY_CACHE_DIR` / `KMOVERLAY_CACHE_MAX_MB` | Pasta e tamanho máximo do cache em disco (padrão: `~/.cache/kmoverlay-translate`, 1 GB). |

Com `KMOVERLAY_PIPELINE=demo`, o leitor de demonstração (`/demo`) funciona sem o Ollama.

</details>

## Desenvolvimento

<details>
<summary><b>Extensão</b> (<code>extension/</code>)</summary>

<br>

```bash
npm run dev              # Chrome, recompila a cada mudança → .output/chrome-mv3-dev
npm run dev:firefox      # Firefox → .output/firefox-mv3-dev
npm test                 # testes (Vitest + happy-dom)
npm run typecheck        # checagem de tipos
npm run icons            # regenera os ícones PNG a partir de assets/icon.svg (precisa de rsvg-convert)
```

O modo de desenvolvimento não abre o navegador: carregue a pasta `-dev` como extensão temporária, como na instalação.

</details>

<details>
<summary><b>Servidor</b> (<code>server/</code>)</summary>

<br>

```bash
uv run pytest                              # testes
uv run ruff check src tests benchmarks     # lint
uv run ruff format src tests benchmarks    # formatação
uv run python benchmarks/compare_translators.py --models gemma3:4b qwen3:4b   # compara modelos do Ollama
```

Os resultados do benchmark estão em [docs/benchmark-fase-0.md](docs/benchmark-fase-0.md).

</details>

<details>
<summary><b>Estrutura do repositório</b></summary>

<br>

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
docs/            plano de implementação, benchmark e imagens deste README
```

</details>

As regras para quem contribui (inclusive assistentes de IA) estão no [AGENTS.md](AGENTS.md).

## Privacidade

- Imagens e textos vão só para o servidor local configurado.
- O token fica em `storage.local` da extensão e no `.env` do servidor, que não vai para o git.
- A extensão só roda nos sites que você ligar.
- Os textos lidos das páginas não aparecem nos logs.

## Licença

[GPL-3.0](LICENSE). As fontes Inter e Space Grotesk, embutidas na extensão, usam a licença SIL Open Font License; os textos estão em `extension/public/fonts/`.
