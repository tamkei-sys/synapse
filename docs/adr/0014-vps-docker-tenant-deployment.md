# 0014 — Docker テナントとしての VPS デプロイ

- Status: accepted
- Date: 2026-12-07

## Context

[ADR-0013](0013-vps-native-deployment.md) の間借り先（YOKOITO の Xserver VPS）から、
新極真会 大会管理システムの本番 VPS（Ubuntu 24.04 / 8 vCPU / 24GB）へ引っ越す。

引っ越し先は 0013 の前提と構成がまったく違う:

- ホストに nginx / PostgreSQL / Node が**無い**。すべて Docker で動いている。
- 80/443 は新極真会の `https-portal` コンテナが占有している。
- 同居テナントの前例（`/opt/wfko-demo`, `/opt/localcolabo`）は、専用 compose・
  専用ネットワーク・専用 DB・メモリ上限・専用の公開ポートで隔離されている。

最優先の制約は 0013 と同じく **既存システム（今回は新極真会の本番）に一切影響を
与えない**こと。0013 の方式（systemd + システム Postgres + システム nginx）を
持ち込むと、本番ホストへのパッケージ導入と 80/443 での衝突が避けられない。

## Decision

SYNAPSE 一式を **専用の compose プロジェクト `synapse`** として載せる。資材は
`infra/vps-docker/`。0013 の資材（`infra/vps/`）は現行 VPS が動いている間は残す。

### 隔離の契約

- 専用 compose プロジェクト・専用ブリッジネットワーク・専用 named volume。
  他テナントのネットワーク / volume / コンテナは一切参照しない。
- 公開ポートは **1 つだけ**（`SYNAPSE_PORT` → web コンテナの 80）。80/443 には触れない。
- 全サービスにメモリ上限と CPU 上限、json ログの上限（10MB × 3）を付ける。
- ホスト側の配置は前例どおり `/opt/synapse/{app,env}`。

### 構成

| サービス | イメージ | 役割 |
|---|---|---|
| `postgres` | `pgvector/pgvector:pg16` | `synapse_prod`。ポート非公開 |
| `typesense` | `typesense/typesense:27.1` | 検索。ポート非公開 |
| `migrate` | `synapse-app` | 起動時に 1 回 Drizzle migration を流して終了 |
| `api` | `synapse-app` | `node server.mjs`（0013 の Node アダプタをそのまま使う） |
| `sync` | `synapse-app` | Hocuspocus。MCP もこのコンテナ内で exec する |
| `web` | `synapse-web` | nginx。静的バンドル配信 + `/trpc` `/api` `/sync` プロキシ |

アプリのコードは変更しない。`apps/api/server.mjs` と同一オリジン構成は 0013 のまま。

### ビルドは共有ホストの外で行う

`build-images.sh` が `git archive <tree-ish>` をそのまま `docker buildx build` に
パイプして `linux/amd64` イメージを作り、`docker save | ssh … docker load` で運ぶ。

- 本番ホストで `pnpm install` / Vite ビルドを走らせない（CPU・メモリの競合を作らない）。
- ビルドコンテキストがコミット済みの内容だけになる（0013 の `git archive` 転送と同じ
  理由 — untracked のトークン入りスクリプトをイメージに焼き込まない）。
- web バンドルは公開オリジンをビルド時に焼き込むため、オリジンが変わったら再ビルドする。

### MCP（SSH stdio）

`mcp-stdio.sh` は `docker exec -i` で **sync コンテナの中**に MCP プロセスを起動する。
内部 doc-write API（[ADR-0011](0011-mcp-doc-body-write.md)）は sync コンテナの
ループバックに閉じたままで、ネットワーク名前空間を共有する MCP だけが届く。
API トークンはホストの `/opt/synapse/env/mcp.env` から変数名で渡す（引数に値を出さない）。

### 公開方法

当面は 0013 と同じ **専用ポートの HTTP**。80/443 と `https-portal` に触れないため。
HTTPS は、ホスト側の入口を増やさないトンネル方式（Cloudflare Tunnel 等）で
後から compose に 1 サービス足す形を想定する。

検討した代替案:

- **0013 方式をそのまま移植**: 本番ホストへ nginx / Postgres / Node を導入することになり、
  80/443 でも衝突する。却下。
- **新極真会の `https-portal` に SYNAPSE 用ドメインを追加**: 本番の設定変更と再起動が
  要り、`karate-network.com` が一時停止する。却下。
- **共有ホスト上でビルド**: 手順は単純だが、数分間 CPU とメモリを本番と奪い合う。却下。

## Consequences

- 0013 の Consequences（Workers 固有機能は無効、webhook 未設定、HTTP 公開）はそのまま残る。
- DB はコンテナ内なので、引っ越しは `pg_dump` → リストアで行う。Typesense の索引は
  書き込み時 upsert でしか作られないため、リストア後に
  `apps/api/scripts/reindex-search.mjs` で作り直す。
- シークレットは `init-env.sh` が引っ越し先で新規生成する。パスワードハッシュ（scrypt）と
  API トークンのハッシュ（SHA-256）はどちらもサーバーの秘密鍵に依存しないので、
  `BETTER_AUTH_SECRET` が変わっても既存ユーザーはログインできる（セッションだけ無効になる）。
- イメージは dev 依存込みのワークスペース全体を含む（migrate が `tsc -b && drizzle-kit
  migrate` を走らせるため）。サイズは大きいが、構成の単純さを優先した。
- バックアップ（`pg_dump` の定期実行）はこの ADR の範囲外。運用開始前に別途決める。

## 追記（2026-12-07）— 移行先を専用 VPS に変更、HTTPS は Caddy

同日中に移行先を変更した。新極真会 VPS への間借りは取りやめ、SYNAPSE 専用の
Xserver VPS（Ubuntu 24.04 / 3 vCPU / 2GB）へ載せる。新極真会 VPS 上で検証に使った
コンテナは停止済みで、本番運用はしていない。

`infra/vps-docker/` の資材はそのまま使う。専用ホストでは「80/443 に触れない」制約が
無くなるので、次を足した:

- **`compose.https.yml`（上乗せ構成）+ `Caddyfile`**: `caddy:2-alpine` が 80/443 を
  受け、Let's Encrypt 証明書を自動取得・更新して `web:80` へ中継する。`web` は
  `SYNAPSE_PORT=127.0.0.1:8080` でループバックにだけ公開する。
- **ドメイン**: Xserver の無料サブドメイン `synapse.xvps.jp`。公開オリジンは
  `https://synapse.xvps.jp`。
- **外側の関門**: VPS パネルのパケットフィルターを ON にし、TCP 22 / 80 / 443 だけを通す。

上乗せ構成に分けたのは、共有ホスト向けの `compose.yml`（公開ポート 1 つ、80/443 不使用）
の契約を変えずに残すため。共有ホストでは `compose.https.yml` を使わない。

Caddy を選んだ理由と代替案:

- **Caddy**: 証明書の取得・更新・http→https リダイレクトが設定 3 行で済み、追加の
  定期ジョブが要らない。採用。
- **既存の nginx（web）+ certbot**: イメージ追加は無いが、証明書の初回発行と更新のための
  コンテナ・共有 volume・nginx リロードの仕組みを自前で持つことになる。却下。
- **Cloudflare Tunnel**: 入口を開けずに済むが、外部アカウントと独自ドメインが要る。
  無料サブドメインでは使えない。却下。

`mem_limit` の合計（約 4GB）は 2GB のホストを超えるが、上限であって予約ではなく、
アイドル時の実使用は合計 200MB 弱。ホストには 2GB の swap がある。

## 追記（2026-12-07）— バックアップ

Consequences で先送りにしていたバックアップを、運用開始に合わせて決めた。

- **対象は DB のみ**。本文・Yjs 状態・インライン画像は Postgres にあり、検索索引は
  `reindex-search.mjs` で再生成でき、シークレットは新ホストで作り直せる。
- **方法**: ホストの systemd タイマー（`synapse-backup.timer`、毎日 03:30 頃）が
  `backup.sh` を実行し、`pg_dump` の custom 形式で `/opt/synapse/backups/` に保存する。
  14 世代を残す。保存前に `pg_restore --list` で読めることを確認する。
- **復元の検証**: `restore-check.sh` が使い捨ての Postgres コンテナへ復元して件数を
  突き合わせる。引っ越しで実績のある `pg_dump` → `pg_restore` と同じ経路。
- cron ではなく systemd タイマーにしたのは、実行結果が journal に残り、停止中に
  逃した回を起動時に取り戻せる（`Persistent=true`）ため。新しい依存は無い。
- **ホスト外の控えは、運用者の機械へ引き取る**。`pull-backup.sh` が最新のダンプを
  SSH で取得し、SHA-256 をホスト側と照合して保存する。Cloudflare R2 への自動複製も
  検討したが、契約に支払い方法の登録が要るため見送った。新しいアカウントも依存も
  要らない方法を先に置く。

残る穴: ホスト外の控えは手動で、引き取った時点のものしか無い。また、バックアップの
失敗は systemd のユニット失敗として記録されるだけで、通知は無い。
