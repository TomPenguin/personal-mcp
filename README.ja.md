# personal-mcp

自分専用の MCP サーバーを Cloudflare Workers に置き、選んだ GitHub アカウントだけが使えるようにします。

[English](README.md)

`personal-mcp` は、個人用の MCP サーバーに必要な土台を提供します。

- **GitHub ログイン**: 自分で作る GitHub OAuth アプリを使います。
- **許可リスト**: 接続を許す GitHub ユーザー名の一覧です。未設定だとサーバーは起動せず、リクエストのたびにも確認します。
- **承認画面**: 新しい MCP クライアントが接続する前に表示します。
- **MCP エンドポイント**: `/mcp` で受け付けます。MCP クライアントとは OAuth 2.1 でやり取りします。

ツールは自分で書きます。

| パッケージ | 役割 |
| --- | --- |
| [`personal-mcp`](packages/personal-mcp) | Worker を組み立てるライブラリ |
| [`create-personal-mcp`](packages/create-personal-mcp) | 新しいプロジェクトを作る |

## プロジェクトを作る

```sh
npm create personal-mcp@latest
```

プロジェクト名と、接続を許す GitHub ユーザー名を尋ねます。最後に、ローカルで動かすコマンド、デプロイのコマンド、本番前の確認項目を表示します。デプロイはしません。

## サーバーを書く

```ts
// src/index.ts
import { createPersonalMcp, defineTool, whoami } from "personal-mcp";
import { z } from "zod";

const addNote = defineTool({
	name: "add_note",
	description: "Saves a note.",
	input: z.object({ text: z.string() }),
	run: async ({ text }, { env, user }) => {
		await env.NOTES.put(crypto.randomUUID(), JSON.stringify({ text, by: user.login }));
		return "Saved.";
	},
});

export default createPersonalMcp({
	name: "my-mcp",
	allowlist: ["your-github-username"],
	tools: [whoami, addNote],
});
```

### ツール

`defineTool` に渡す項目:

| 項目 | 説明 |
| --- | --- |
| `name` | 重複しない名前。英数字と `_` `-` `.` が使えます。 |
| `description` | ツールの説明。モデルが読みます。 |
| `input` | 入力のスキーマ（任意）。例: `z.object({ ... })`。`run` の前に入力を検証します。 |
| `title`, `annotations` | 表示名と、`{ readOnlyHint: true }` などのヒント（任意） |
| `run(input, context)` | 処理本体。`context.user` はログイン中の GitHub アカウント（`login`, `name`）、`context.env` は Worker のバインディングと secret です。 |

`run` は文字列、JSON にできる値、MCP の `CallToolResult` のいずれかを返します。例外を投げると、クライアントにはエラーとして返ります。

`env` の型は `wrangler types` が作る `Env` です。別の型を使うときは、`run: (input, context: ToolContext<MyEnv>) => ...` のように context に型を付けます。

例として `whoami` を同梱しています。ログイン中のアカウントを返します。

### ツールで使う API キー

Worker の secret として登録し、`env` から読みます。

```sh
npx wrangler secret put WEATHER_API_KEY
```

ローカルで動かすときは、同じ名前で `.dev.vars` に書きます。

## 設定

`createPersonalMcp` のオプション:

| オプション | 必須 | 説明 |
| --- | --- | --- |
| `name` | はい | MCP クライアントと承認画面に表示するサーバー名 |
| `allowlist` | はい | 接続を許す GitHub ユーザー名。大文字と小文字は区別しません。 |
| `tools` | はい | `defineTool` で作ったツール |
| `description` | いいえ | 承認画面に表示する一行の説明 |
| `version` | いいえ | MCP クライアントに伝えるバージョン。既定は `0.0.0` です。 |

Worker に必要なバインディングと secret:

| 名前 | 種類 | 説明 |
| --- | --- | --- |
| `OAUTH_KV` | KV namespace | OAuth のクライアント、許可、トークンを保存します。 |
| `GITHUB_CLIENT_ID` | secret | GitHub OAuth アプリの値 |
| `GITHUB_CLIENT_SECRET` | secret | GitHub OAuth アプリの値 |
| `COOKIE_ENCRYPTION_KEY` | secret | 32 文字以上のランダムな値。例: `openssl rand -hex 32` |
| `MCP_RESOURCE` | 変数（任意） | MCP エンドポイントの公開 URL。既定は `<リクエストのオリジン>/mcp` です。 |

Worker には互換性フラグ `nodejs_compat` と `global_fetch_strictly_public` が必要です。`create-personal-mcp` で作ったプロジェクトには設定済みです。

## GitHub OAuth アプリ

GitHub の Settings > Developer settings > OAuth Apps で作り、Authorization callback URL を `<サーバーの URL>/callback` にします。ローカル用（`http://localhost:8788/callback`）と本番用は別のアプリにします。

サーバーは GitHub にスコープを要求しません。読むのはログインしたアカウントの公開プロフィールだけです。

## クライアントが接続する流れ

1. MCP クライアントが自身を登録し、ブラウザで `/authorize` を開きます。
2. 承認画面に、クライアント名とアクセスの送り先が表示されます。自分で始めた接続だけを承認します。
3. GitHub でログインします。
4. アカウントが許可リストにあれば、クライアントは `/mcp` 用のトークンを受け取ります。なければ「Access denied」で止まります。

承認はクライアントごとに 30 日間ブラウザに記憶されます。

## 本番前の確認

- 許可リストには自分が管理するアカウントだけを入れる。GitHub のユーザー名を変えたら許可リストも直す（古い名前は他人が取得できるため）。
- 本番では専用の GitHub OAuth アプリを使い、callback URL は `https` にする。
- 本番の `COOKIE_ENCRYPTION_KEY` は新しいランダム値を `wrangler secret put` で登録する。
- `.dev.vars` をコミットしない。ツールの API キーはコードに書かず secret にする。
- どのツールも、許可リストの誰が実行しても安全にする。モデルからの入力は信用しない。
- アカウントを外すときは、許可リストから消して再デプロイする。そのアカウントのトークンはすぐに使えなくなる。

## 開発

```sh
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

## ライセンス

MIT
