# SYNAPSE VPS deployment — Docker tenant (ADR-0014)

全部 Docker で動いている共有 VPS に、SYNAPSE を**専用 compose プロジェクト**として
間借りさせる資材。背景と判断は [ADR-0014](../../docs/adr/0014-vps-docker-tenant-deployment.md)。
ホストに直接入れる旧方式は [infra/vps/](../vps/README.md)（ADR-0013）。

同じ資材は、SYNAPSE が 80/443 を占有してよい**専用ホスト**でも使える。その場合は
[専用ホストで HTTPS 公開する](#専用ホストで-https-公開するcaddy) の上乗せ構成を足す
（ADR-0014 の追記を参照）。

## 構成

```
インターネット → <host>:<SYNAPSE_PORT>（唯一の公開ポート）
                   └── web（nginx）
                        ├── /            … Vite ビルド（イメージに同梱）
                        ├── /trpc /api   … api:8790（Node + apps/api/server.mjs）
                        ├── /healthz     … 同上
                        └── /sync (ws)   … sync:8791（Hocuspocus）
postgres（pgvector/pgvector:pg16, synapse_prod）  … ポート非公開
typesense（27.1）                                 … ポート非公開
migrate                                           … 起動時に 1 回だけ走って終了
```

ホスト上のレイアウト:

```
/opt/synapse/
├── app/   # git archive で展開されるリポジトリ（compose.yml と補助スクリプトを使う）
└── env/   # compose.env / mcp.env（700, 各600。ホスト上で生成し持ち出さない）
```

データは named volume `synapse_pgdata` / `synapse_tsdata` に入る。

## 同居ホストへの約束

- 触るのは `/opt/synapse` と compose プロジェクト `synapse` のものだけ。
- 80/443、他テナントの compose・ネットワーク・volume・DB には触れない。
- ビルドはホストの外で行う（下記）。ホスト上では `docker load` と `up -d` だけ。
- 全サービスにメモリ・CPU・ログの上限がある（合計メモリ上限は約 4GB）。

## 1. イメージをビルドする（開発機で）

```bash
bash infra/vps-docker/build-images.sh http://<host>:<port>
```

`git archive HEAD` がビルドコンテキストになるので、コミット済みの内容だけが入る。
`synapse-app:<tag>` と `synapse-web:<tag>`（`<tag>` は HEAD の短縮ハッシュ）ができる。
公開オリジンは web バンドルに焼き込まれるので、オリジンを変えたら再ビルドする。

## 2. ホストへ運ぶ

```bash
git archive HEAD | ssh <ssh-host> 'mkdir -p /opt/synapse/app && tar -x -C /opt/synapse/app'
docker save synapse-app:<tag> synapse-web:<tag> | gzip | ssh <ssh-host> 'gunzip | docker load'
```

## 3. 初回セットアップ（ホスト上）

```bash
bash /opt/synapse/app/infra/vps-docker/init-env.sh http://<host>:<port> <port>
```

`/opt/synapse/env/compose.env` にシークレットを生成する。既にあれば何もしない。

## 4. 起動 / 更新（ホスト上）

```bash
SYNAPSE_IMAGE_TAG=<tag> docker compose --env-file /opt/synapse/env/compose.env -f /opt/synapse/app/infra/vps-docker/compose.yml up -d
```

`migrate` が Drizzle migration を流し終えてから `api` / `sync` が起動する。
稼働中のタグを固定したいときは、`compose.env` に `SYNAPSE_IMAGE_TAG=<tag>` の行を足しておけば
コマンドの先頭に書かなくてよい（更新時はその行を書き換える）。

## 専用ホストで HTTPS 公開する（Caddy）

80/443 を SYNAPSE が使ってよいホスト限定。[compose.https.yml](compose.https.yml) が
`caddy` サービス（`caddy:2-alpine`）を足し、[Caddyfile](Caddyfile) の設定で
Let's Encrypt 証明書の取得・更新と `web` への中継を行う。

```
インターネット → :80 / :443 … caddy（証明書の自動取得、http→https リダイレクト）
                              └── web:80（以降は上の構成図と同じ）
```

前提: ドメインの A レコードがこのホストを指していること、80/443 が外から届くこと
（証明書の発行に必要）。

1. イメージは https のオリジンでビルドする:

   ```bash
   bash infra/vps-docker/build-images.sh https://<domain>
   ```

2. 初回セットアップでは、`web` をループバックにだけ公開する:

   ```bash
   bash /opt/synapse/app/infra/vps-docker/init-env.sh https://<domain> 127.0.0.1:8080
   ```

3. 起動 / 更新は `-f` を 2 つ並べる:

   ```bash
   SYNAPSE_IMAGE_TAG=<tag> docker compose --env-file /opt/synapse/env/compose.env -f /opt/synapse/app/infra/vps-docker/compose.yml -f /opt/synapse/app/infra/vps-docker/compose.https.yml up -d
   ```

ヘルスチェックはホスト上で `curl http://127.0.0.1:8080/healthz`、外からは
`curl https://<domain>/healthz`。証明書は volume `synapse_caddy_data` に入る。
各サービスの `mem_limit` は上限であって予約ではないが、合計はメモリ 2GB のホストを
超える。実測のアイドル使用量は合計 200MB 弱。

## 別ホストからデータを引っ越す

1. 旧ホストで `pg_dump --format=custom --no-owner --no-privileges` を取り、新ホストの
   `postgres` コンテナへ `pg_restore --clean --if-exists --no-owner` で流し込む
   （`api` / `sync` は止めておく）。
2. 検索索引を作り直す（索引は書き込み時にしか更新されないため）:

   ```bash
   docker compose --env-file /opt/synapse/env/compose.env -f /opt/synapse/app/infra/vps-docker/compose.yml exec api node scripts/reindex-search.mjs
   ```

シークレットは新ホストで生成したものを使う。パスワードと API トークンのハッシュは
サーバーの秘密鍵に依存しないので、ユーザーは再ログインするだけでよい。

## Claude Code から MCP 操作する（SSH stdio）

1. トークン発行（ホスト上。平文は `env/mcp.env`(600) にだけ書かれ、画面には末尾 8 文字しか出ない）:

   ```bash
   bash /opt/synapse/app/infra/vps-docker/issue-mcp-token.sh <workspace-slug>
   ```

2. ローカルの MCP 設定:

   ```json
   "synapse-vps": {
     "type": "stdio",
     "command": "ssh",
     "args": ["-o", "BatchMode=yes", "<ssh-host>", "bash",
              "/opt/synapse/app/infra/vps-docker/mcp-stdio.sh"]
   }
   ```

MCP プロセスは sync コンテナの中で動くので、本文編集ツールが使う内部 doc-write API は
コンテナのループバックに閉じたまま届く。

## 運用メモ

- 状態: `docker compose -p synapse ps`
- ログ: `docker compose -p synapse logs -f api`（`sync` / `web` も同様）
- ヘルスチェック: `curl http://127.0.0.1:<port>/healthz`
- Docker が公開するポートは ufw を通らない。外側の関門は VPS パネルのパケットフィルター。
- GitHub webhook / OAuth / Anthropic API は未設定（`compose.yml` の `api` に env を足せば有効化される）
- バックアップは未整備（ADR-0014 Consequences）。

## 撤収手順（すべて `synapse` 名前空間に閉じている）

```bash
docker compose -p synapse down          # コンテナとネットワークを消す。volume は残る
docker volume rm synapse_pgdata synapse_tsdata   # データも消す場合のみ。元に戻せない
docker image rm synapse-app:<tag> synapse-web:<tag>
```

その後 `/opt/synapse` を削除する。
