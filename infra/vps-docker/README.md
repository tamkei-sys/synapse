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

### 同じドメインに別のサービスをぶら下げる

Caddy は、ホストの `/opt/synapse/caddy-extra/`（`SYNAPSE_CADDY_EXTRA` で変更可）にある `*.caddy` を
サイトの設定へ読み込む。同居させるサービスは、そこへ `handle` / `handle_path` のルートを 1 ファイル置き、
自分の compose で外部ネットワーク `synapse-edge` に参加する。SYNAPSE の compose と `Caddyfile` は書き換えない。

- `synapse-edge` は Caddy と同居サービスだけが居るネットワークで、外へは出られない（`internal`）。
  同居サービスから postgres / typesense / api / sync は見えない。
- ファイルを置いた・変えたあとは、Caddy に読み込み直させる（無停止）:

  ```bash
  docker exec synapse-caddy-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile && docker exec synapse-caddy-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
  ```

- ファイルが 1 つも無ければ、追加ルートは無い（起動時に警告が 1 行出るだけ）。
- 同じドメインなので、ブラウザから見ると SYNAPSE と同じオリジンになる。ブラウザで開く画面を持つサービスを
  ぶら下げるときは、保存領域（localStorage）とクッキーが共有される前提で判断する。

現在の本番では LocalColabo Hub が `/hub/` 配下に居る（資材は別リポジトリ。ルートは
`/opt/synapse/caddy-extra/localcolabo-hub.caddy`、コンテナは `/opt/localcolabo` の compose）。

### 別のホスト名のサイトを同居させる

別のホスト名で開くサイトは、SYNAPSE のサイトの設定の中には置けない。同じ `/opt/synapse/caddy-extra/` に
`*.site` を置くと、`Caddyfile` のいちばん外側で、独立したサイトとして読み込まれる。

- 中身は、ホスト名ごとのサイトの設定（`example.jp { reverse_proxy サービス名:ポート }` など）。
  コンテナは、上と同じく自分の compose で `synapse-edge` に参加する。
- 証明書は Caddy が自動で取る。先に、そのホスト名の DNS をこのホストへ向けておく。
  向いていないまま読み込ませると、証明書の取得に失敗し続ける。
- 置いた・変えたあとは、上と同じコマンドで確かめてから読み込み直す。
- `Caddyfile` はファイル1つをコンテナへ渡しているので、ホスト側で置き換える（別のファイルにすり替わる）と
  コンテナからは古い中身のままに見える。中身を書き換える形で更新するか、Caddy のコンテナを作り直す。

現在の本番ではミトドケのサイトが `mitodoke.jp` に居る（資材は別リポジトリ。サイトの設定は
`/opt/synapse/caddy-extra/mitodoke.site`、コンテナは `/opt/mitodoke` の compose）。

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

発行スクリプトの既定は「ラベル `vps-claude-code`・90 日・scope `read,write`」。期限が来ると
MCP は起動時に「has expired」と表示して止まるので、同じコマンドで再発行する（設定は変えなくてよい）。
期限と scope は `synapse_whoami` で確認できる。

```bash
bash /opt/synapse/app/infra/vps-docker/issue-mcp-token.sh <workspace-slug> --ttl-days 30
```

ツールを絞りたいときは、MCP 設定の `args` でリモート側のコマンドの前に変数を置く
（`"env"` に書いても `ssh` の向こうには届かない）:

```json
"args": ["-o", "BatchMode=yes", "<ssh-host>", "SYNAPSE_MCP_PROFILE=pm,docs", "bash",
         "/opt/synapse/app/infra/vps-docker/mcp-stdio.sh"]
```

## SSH を持たないクライアントから MCP 操作する（Streamable HTTP）

[ADR-0015](../../docs/adr/0015-mcp-streamable-http.md)。Muse のようにクラウドから繋いでくる
クライアント向け。**既定では起動しない**。有効にするとインターネットに `https://<domain>/mcp` が
開くので、手順 1〜3 を上から順に行う。

1. クライアント専用のトークンを発行する（ラベルを分け、必要最小限の scope と期限にする）。
   平文は `env/mcp-<label>.env`(600) にだけ書かれる:

   ```bash
   bash /opt/synapse/app/infra/vps-docker/issue-mcp-token.sh <workspace-slug> --label muse --scopes read --ttl-days 30
   ```

2. `mcp` サービスを起動する（`--profile mcp-http` を付けたときだけ対象になる）。
   `web` イメージが `/mcp` の転送設定を含む版であること:

   ```bash
   docker compose --env-file /opt/synapse/env/compose.env \
     -f /opt/synapse/app/infra/vps-docker/compose.yml \
     -f /opt/synapse/app/infra/vps-docker/compose.https.yml \
     --profile mcp-http up -d
   ```

3. 疎通確認（トークンを使わずに、入口が閉じていることを確かめる。`401` が返れば正常）:

   ```bash
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://<domain>/mcp -H 'Content-Type: application/json' -d '{}'
   ```

クライアント側は「Streamable HTTP、`Authorization: Bearer <トークン>`、URL は
`https://<domain>/mcp`」で登録する。ツールを絞るなら `https://<domain>/mcp?profile=pm,docs`
（`pm` / `docs` / `db` / `chat` / `inbox` / `ai` / `admin`、省略時は全部）。
Claude Code なら:

```bash
claude mcp add --transport http synapse https://<domain>/mcp --header "Authorization: Bearer <トークン>"
```

HTTP 経由では stdio と次の点が違う（いずれも安全側）:

- 期限なしのトークンは拒否する（`403`）。
- 破壊的なツール（ゴミ箱、本文の全置換、ステータス変更、削除など）は 2 段階になる。1 回目は
  プレビューと `confirmToken` を返すだけで、同じ引数に `confirm` を付けた 2 回目で実行される
  （1 回限り・60 秒）。
- 画像ツールの `path` は使えない（`dataUrl` か `bytes` + `mime` で渡す）。
- トークンごとに 60 リクエスト/分・書き込み 10 回/分。超えると `429` と `Retry-After`。
- ブラウザからの呼び出し（`Origin` ヘッダー付き）は拒否する。

止めるとき:

```bash
docker compose -p synapse --profile mcp-http stop mcp
```

トークンを無効にするときは、同じラベルで再発行する（古いものは失効する）か、
設定画面の API トークンから失効させる。`compose.env` で調整できる値は
`MCP_TRUSTED_PROXY_HOPS`（手前のリバースプロキシの段数。Caddy → nginx の構成で 2）。

## 運用メモ

- 状態: `docker compose -p synapse ps`
- ログ: `docker compose -p synapse logs -f api`（`sync` / `web` も同様）
- ヘルスチェック: `curl http://127.0.0.1:<port>/healthz`
- Docker が公開するポートは ufw を通らない。外側の関門は VPS パネルのパケットフィルター。
- GitHub webhook / OAuth / Anthropic API は未設定（`compose.yml` の `api` に env を足せば有効化される）
- バックアップは [バックアップと復元](#バックアップと復元) を参照。

## バックアップと復元

守る対象は DB だけでよい。ページ本文・Yjs の状態・画像（インライン保存）はすべて
Postgres に入っている。検索索引は DB から作り直せ、シークレットは新ホストで再生成する
（ログインし直しになるだけ）ので、どちらもバックアップしない。

### 毎日の自動バックアップ（ホスト上）

```bash
bash /opt/synapse/app/infra/vps-docker/install-backup-timer.sh
```

systemd タイマー `synapse-backup.timer` が毎日 03:30 頃（ホストのローカル時刻）に
[backup.sh](backup.sh) を走らせ、`/opt/synapse/backups/synapse_prod-<日時>.dump`
（`pg_dump` の custom 形式、700/600）を作る。新しい順に 14 世代を残し、古いものは消す
（`SYNAPSE_BACKUP_KEEP` で変更可）。中身を読めないダンプは保存されない。

- 今すぐ取る: `systemctl start synapse-backup.service`
- 結果を見る: `journalctl -u synapse-backup.service -n 5 -o cat`
- 次回の予定: `systemctl list-timers synapse-backup.timer`

### 復元できることを確かめる

```bash
bash /opt/synapse/app/infra/vps-docker/restore-check.sh
```

最新のダンプを使い捨ての Postgres コンテナ（ネットワーク無し・tmpfs）へ復元し、
テーブルごとの件数を稼働中の DB と並べて表示する。稼働中の DB は読むだけ。

### 実際に復元する

稼働中の DB を**上書きする**操作。`api` / `sync` を止めてから流し込み、索引を作り直す:

```bash
cd /opt/synapse/app/infra/vps-docker
C="docker compose --env-file /opt/synapse/env/compose.env -f compose.yml -f compose.https.yml"
$C stop api sync
docker exec -i synapse-postgres-1 pg_restore -U synapse -d synapse_prod --clean --if-exists --no-owner --no-privileges --exit-on-error < /opt/synapse/backups/<ファイル名>.dump
$C up -d
$C exec -T api node scripts/reindex-search.mjs < /dev/null
```

### ホスト外に控えを取る（手元の機械で）

ホスト上のダンプだけでは、ホストごと失ったときに戻せない。手元の機械から:

```bash
bash infra/vps-docker/pull-backup.sh <ssh-host>
```

[pull-backup.sh](pull-backup.sh) がホストの最新のダンプを `~/synapse-backups/`（700/600）へ
コピーし、SHA-256 がホスト側と一致したときだけ残す。新しい順に 14 世代を残す
（`SYNAPSE_PULL_KEEP` で変更可、保存先は第 2 引数で変更可）。ホスト側は読むだけ。

ダンプには全ワークスペースの内容とパスワードのハッシュが入っている。保存先は
暗号化されたディスクに置き、同期・共有フォルダの中には置かない。

戻すときは、ダンプをホストの `/opt/synapse/backups/` へ送ってから「実際に復元する」の
手順で流し込む。

### 限界

- ホスト外の控えは手動。`pull-backup.sh` を走らせた時点のものしか手元に無い。
- バックアップの失敗を知らせる通知は無い。`systemctl list-units --failed` か journal で確認する。

## 撤収手順（すべて `synapse` 名前空間に閉じている）

```bash
docker compose -p synapse down          # コンテナとネットワークを消す。volume は残る
docker volume rm synapse_pgdata synapse_tsdata   # データも消す場合のみ。元に戻せない
docker image rm synapse-app:<tag> synapse-web:<tag>
```

その後 `/opt/synapse` を削除する。
