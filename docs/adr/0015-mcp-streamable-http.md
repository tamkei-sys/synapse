# 0015 — MCP の Streamable HTTP 公開

- Status: proposed
- Date: 2026-12-07

## Context

MCP サーバー（`apps/mcp`）は stdio だけを話す。本番では
[ADR-0014](0014-vps-docker-tenant-deployment.md) のとおり、Claude Code が SSH 越しに
sync コンテナの中へ起動する。この方式は SSH を持つクライアントにしか使えない。

Meta の Muse のようにクラウドから繋いでくるエージェントは、ローカルプロセスも SSH も
持たない。繋ぎ方は「Streamable HTTP の URL と `Authorization: Bearer` ヘッダー」だけである
（LocalColabo Hub がこの形で Muse と疎通している）。[design.md](../design.md) §11.2 と
[integrations/claude-code.md](../integrations/claude-code.md) も当初から HTTP + Bearer を
想定しており、stdio のみの現状は設計との差分でもある。

HTTP で公開すると、stdio では成り立っていた前提が 3 つ崩れる。

1. **呼び出し元がユーザーの手元にいない。** stdio のトークン保持者は SSH も持つ本人だが、
   HTTP ではトークンだけが関門になる。
2. **クライアントが確認してくれる保証がない。** 書き込みの確認は `destructiveHint` 注釈を
   見た Claude Code 側に任せてきた（CLAUDE.md §6）。他のクライアントが同じ挙動とは限らない。
3. **サーバー側のファイルが読める。** 画像ツールの `path` 引数は MCP プロセスのファイルを
   読む。リモートから呼べると、コンテナ内の任意ファイル（`/proc/self/environ` を含む）を
   画像として持ち出す経路になる。

[ADR-0011](0011-mcp-doc-body-write.md) は doc-write API を「内部限定、公開ルートに出さない」
と定めている。本番では sync コンテナのループバックにあり、同じネットワーク名前空間で動く
MCP だけが届く。HTTP 用の MCP をどこで動かすかは、この制約と両立させる必要がある。

## Decision

`apps/mcp` に **Streamable HTTP の入口（`http.ts`）を追加**する。stdio の入口（`index.ts`）は
そのまま残し、ツール定義・scope 判定・監査つきの呼び出し処理は `server.ts` に寄せて両方から使う。

### トランスポート

- **ステートレス**。POST ごとに Bearer を照合し、そのトークン専用のサーバーを組み立て、
  JSON で即答する（`sessionIdGenerator` なし、`enableJsonResponse`）。セッションを持たないので、
  盗めるセッションも再起動で失うものもない。失効・期限切れは次のリクエストから効く。
- 受けるのは `POST /mcp` だけ。GET / DELETE は 405。ツールの絞り込みは `?profile=pm,docs`。
- **新しいライブラリは入れない。** `@modelcontextprotocol/sdk`（導入済み 1.29.0）の
  `StreamableHTTPServerTransport` と `node:http` で足りる。レート制限と確認トークンも
  自前の小さなメモリ実装にした（単一プロセスなので共有ストアは不要）。

### HTTP だけに課す制限

| 制限 | 理由 |
|---|---|
| 期限なしトークンを拒否（403） | トークンが唯一の関門なので、漏洩の被害期間を必ず有限にする |
| 破壊的ツールは preview → `confirmToken` の 2 段階 | クライアントの確認に頼らない。トークンは 1 回限り・60 秒・(API トークン, ツール, 引数) に束縛 |
| 画像ツールの `path` を無効化 | サーバー側ファイルの読み出しを塞ぐ。`dataUrl` / `bytes` は使える |
| トークン単位のレート制限（60 リクエスト/分、書き込み 10/分） | [security.md](../security.md) §4 の実装 |
| `Origin` ヘッダー付きは許可リスト以外を拒否 | ブラウザ経由で他人のトークンを使わせる攻撃を塞ぐ |
| 認証失敗は接続元あたり 20 回/分まで | DB への総当たり負荷を抑える |

stdio には課さない。stdio の利用者は自分でプロセスを起動した本人であり、Claude Code は
注釈を見て確認する。ただし stdio でも `SYNAPSE_MCP_CONFIRM=1` で 2 段階確認を有効にできる。

確認フローの対象は `DESTRUCTIVE_TOOLS`（ゴミ箱、本文の全置換、ステータス変更、各種削除、
メンバー権限、cc 起動など）。`dryRun: true` の呼び出しは何も書かないので対象外。

### 配置

compose に **`mcp` サービス**を追加し、`network_mode: "service:sync"` で sync コンテナの
ネットワーク名前空間を共有させる。

- doc-write API はループバックのまま届く。**ADR-0011 は変更しない。**
- nginx は `location = /mcp` を `sync:8792` に転送する。ホストへの公開ポートは増えない。
- サービスは compose プロファイル `mcp-http` に入れ、**明示的に指定したときだけ起動する**。
  資材を更新しただけでは入口は開かない。

ADR-0014 の「MCP（SSH stdio）」節は有効なまま。本 ADR は経路を 1 本足すもので、置き換えない。

### トークン

発行スクリプトにラベル・期限・scope の指定を足し、失効を (workspace, label) に限定する。
クライアントごとにラベルを分け（例: `muse`）、必要最小限の scope で発行する。

## Alternatives considered

- **`apps/api`（Hono）に `/mcp` を載せる。** design.md の当初案。`apps/mcp` は
  `@synapse/api` に依存しているので循環する。API の開発ランタイムは workerd で、MCP が使う
  `pg` のプールや `node:fs` と相性が悪い。
- **doc-write API を compose 内部ネットワークに開き、`mcp` を独立したネットワークで動かす。**
  構成は素直だが ADR-0011 の追補が要り、共有シークレットだけで守られた書き込み口が
  ループバックの外に出る。名前空間の共有で同じ結果が得られるので採らない。
- **セッションつき（SSE）で動かす。** サーバーから通知を送る用途が今は無い。状態を持つぶん
  攻撃面と運用（再起動時の再接続）が増える。必要になったら別 ADR で足す。
- **OAuth。** 対象クライアントが Bearer ヘッダーで足り、トークン発行の仕組みが既にある。
- **トランスポートを問わず確認フローを必須にする。** Claude Code では確認が二重になり、
  往復が 1 回増える。stdio は任意（環境変数）にとどめる。

## Consequences

- SSH を持たないクライアントが接続できる。Claude Code も `claude mcp add --transport http` で
  SSH なしに使える。
- インターネットに認証つきの入口が 1 つ増える。守りは「160 ビットのトークン + 期限 + scope +
  上の制限」。漏洩が疑われたら同じラベルで再発行すれば旧トークンは失効する。
- `network_mode: "service:sync"` のため、sync を作り直すと `mcp` も作り直しになる
  （`docker compose up -d` が面倒を見る）。sync が落ちている間は `mcp` も通信できない。
- 確認トークンとレート制限はプロセス内メモリ。`mcp` を再起動すると保留中の確認は無効になり、
  制限の窓は初期化される。プロセスを複数に増やすなら共有ストアが要る。
- 監査ログは従来どおり全呼び出しを記録する（preview も記録）。**トランスポート種別と所要時間の
  列は無い**ので、当面はトークンのラベルで呼び出し元を見分ける。列の追加は Drizzle
  マイグレーションを伴うため別 PBI とする。
- Muse に渡した内容は Meta 側で処理される。どのワークスペースをどの scope で見せるかは
  運用上の判断で、本 ADR の範囲外（LocalColabo の役割分担 `docs/roles.md` に従う）。
- 本番での有効化（イメージ更新、`--profile mcp-http`、クライアント用トークンの発行）は
  別途の承認つき作業とする。
