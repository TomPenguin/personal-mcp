# personal-mcp

自分専用のリモート MCP サーバーを Cloudflare Workers で動かします。接続できるのは、指定した GitHub アカウントだけです。

[English](README.md)（英語版が正本です）

> 状態: 試験公開前（0.x）。npm にはまだ公開していません。

## できること

- `https://<worker>.<subdomain>.workers.dev/mcp` で MCP サーバーを提供します（Streamable HTTP）。
- OAuth 2.1 と動的クライアント登録に対応しているので、Claude などの MCP クライアントが自分で接続設定を済ませられます。
- クライアントを認可する前に承認画面を出し、そのあと GitHub でログインしてもらいます。
- トークンを発行するのは、許可リストにある GitHub アカウントだけです。許可リストが空だとサーバーは起動しません。
- ツールは数行で追加できます。サンプルとして `whoami` を同梱しています。

このリポジトリには 2 つのパッケージがあります。

| パッケージ | 役割 |
| --- | --- |
| [`personal-mcp`](packages/personal-mcp) | 設定オブジェクトから Worker を組み立てるライブラリ |
| [`create-personal-mcp`](packages/create-personal-mcp) | プロジェクトを作り、設定の手順を案内する CLI |

## クイックスタート

```bash
npm create personal-mcp@latest
```

CLI がプロジェクトのフォルダ、Worker 名、接続を許可する GitHub ユーザー名を順に聞き、残りの手順を表示します。

1. `npm install` で依存をインストールします。
2. GitHub の OAuth アプリを 2 つ作ります（GitHub の Settings > Developer settings > OAuth Apps）。
   - ローカル用: コールバック URL は `http://localhost:8788/callback`
   - 本番用: コールバック URL は `https://<worker>.<subdomain>.workers.dev/callback`
3. ローカルで試します。
   ```bash
   cp .dev.vars.example .dev.vars   # ローカル用 OAuth アプリの値と、openssl rand -hex 32 の出力を入れる
   npm run dev
   npx @modelcontextprotocol/inspector   # http://localhost:8788/mcp に接続する
   ```
4. デプロイします。
   ```bash
   npx wrangler login
   npx wrangler kv namespace create OAUTH_KV   # 表示された id を wrangler.jsonc に書く
   npx wrangler secret put GITHUB_CLIENT_ID
   npx wrangler secret put GITHUB_CLIENT_SECRET
   npx wrangler secret put COOKIE_ENCRYPTION_KEY
   npx wrangler deploy
   ```
5. MCP クライアントから `https://<worker>.<subdomain>.workers.dev/mcp` に接続します。

## 使い方

生成される `src/index.ts` は次のとおりです。

```ts
import { createPersonalMcp, whoami } from "personal-mcp";

const mcp = createPersonalMcp({
  name: "my-mcp",
  allowlist: ["your-github-username"],
  tools: [whoami],
});

// クラス名は wrangler.jsonc の class_name と合わせる
export const PersonalMcpAgent = mcp.McpAgent;
export default mcp.worker;
```

### 設定

| 項目 | 必須 | 内容 |
| --- | --- | --- |
| `name` | はい | MCP クライアントと承認画面に表示するサーバー名 |
| `allowlist` | はい | 接続を許可する GitHub ユーザー名。空や不正な値だと起動しない |
| `tools` | はい | ツールの定義 |
| `description` | いいえ | 承認画面に出す一行説明 |
| `version` | いいえ | MCP クライアントに伝えるサーバーのバージョン |
| `github.scopes` | いいえ | GitHub に求める権限。既定は `["read:user"]` |

### ツールを足す

ツールは、MCP サーバーと、ログイン中のユーザーと Worker の環境を持つコンテキストを受け取ります。

```ts
import { defineTool } from "personal-mcp";
import { z } from "zod";

export const add = defineTool((server, context) => {
  server.registerTool(
    "add",
    {
      description: "Adds two numbers",
      inputSchema: { a: z.number(), b: z.number() },
    },
    async ({ a, b }) => ({
      content: [{ type: "text", text: `${context.user.login}: ${a + b}` }],
    }),
  );
});
```

作ったツールを `tools: [whoami, add]` に足します。

### Worker の設定値

| 名前 | 種類 | 内容 |
| --- | --- | --- |
| `OAUTH_KV` | KV | OAuth のクライアント、許可、トークン、ログイン途中の状態 |
| `MCP_OBJECT` | Durable Object | MCP のセッション |
| `GITHUB_CLIENT_ID` | シークレット | GitHub OAuth アプリの Client ID |
| `GITHUB_CLIENT_SECRET` | シークレット | GitHub OAuth アプリの Client secret |
| `COOKIE_ENCRYPTION_KEY` | シークレット | 32 文字以上のランダムな文字列（`openssl rand -hex 32` など） |
| `MCP_RESOURCE` | 変数（任意） | MCP エンドポイントの公開 URL。既定は `<リクエストのオリジン>/mcp` |

### エンドポイント

| パス | 役割 |
| --- | --- |
| `/mcp` | MCP の窓口。Bearer トークンが必要 |
| `/.well-known/oauth-authorization-server`、`/.well-known/oauth-protected-resource` | OAuth のメタデータ |
| `/register` | 動的クライアント登録 |
| `/authorize` | 承認画面。承認後に GitHub ログインへ進む |
| `/callback` | GitHub からの戻り先。許可リストを確かめる |
| `/token` | トークンの発行 |

## セキュリティ

クライアントを登録しただけでは接続できません。トークンの発行には、次のすべてが必要です。

1. 利用者が承認画面でクライアントを承認する。
2. 利用者が GitHub でログインする。
3. その GitHub アカウントが許可リストにある。

許可リストは MCP へのリクエストごとにも確かめます。アカウントを許可リストから外して再デプロイすれば、トークンが残っていても接続できなくなります。

ほかにも、承認フォームの使い捨て CSRF トークン、承認したブラウザへのログイン状態の紐付け、フォームの状態と cookie への署名、`__Host-` cookie、画面の厳しい Content Security Policy で守っています。

### 本番に出す前の確認項目

- [ ] 許可リストには自分が管理するアカウントだけが入っている。GitHub のユーザー名を変えたら許可リストも直す（古い名前は他人が取得できる）。
- [ ] 本番では専用の GitHub OAuth アプリを使い、コールバック URL が https になっている。
- [ ] `COOKIE_ENCRYPTION_KEY` は新しく作ったランダムな値で、`wrangler secret put` で設定している。
- [ ] `.dev.vars` などの秘密情報をコミットしていない。
- [ ] GitHub に求める権限は必要最小限になっている。
- [ ] どのツールも、許可リストの誰が実行しても問題ない。モデルから渡る入力は信用しない前提で書いている。
- [ ] 承認画面では、自分で始めた接続だけを、リダイレクト URI を確かめてから承認する。

## 設計

ライブラリは、OAuth の流れ・承認画面・許可リスト（`src/core`）と、ホスティング環境に依存する部分（状態の保存、秘密情報、Worker の入口。`src/adapters`）を分けています。いまあるのは Cloudflare Workers 用だけです。

MCP のセッションは Agents SDK の `McpAgent` と Durable Objects で動かしています。Agents SDK は `McpAgent` への機能追加を止めているため、今後のバージョンで後継の仕組みへ移る可能性があります。その場合も設定の書き方は変えない方針です。

## 開発

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## ライセンス

[MIT](LICENSE)
