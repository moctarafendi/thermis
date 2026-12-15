# Redis source (infra/redis)

Thermis builds its Redis image (`infra/docker/redis.Dockerfile`, service `redis` in
`infra/docker/docker-compose.yml`) from the source in this folder, not from an image on Docker Hub.
Images are kept in the company's Harbor registry. The source is kept here so that the image can be
rebuilt at any time without Redis Ltd., GitHub or Docker Hub.

| Path | What |
|---|---|
| `source/` | The official release tarball, unpacked as is (without its top-level `redis-<version>/` folder) |
| `redis.lock` | Version, download URL, SHA-256 of the tarball, import date |
| `redis.sha256sums` | SHA-256 of every file in `source/` |
| `redis.executables` | Files that are executable in the release (git index mode `100755`) |

## Rules

- **Never edit `source/` by hand.** `scripts/vendor/redis-verify.sh` (run by CI and by the image
  build) fails on any changed, missing or extra file and on a wrong executable bit.
- `.gitattributes` keeps `source/` byte for byte (`-text`) on every OS. `core.autocrlf=true` on
  Windows does not change it.
- The release carries its own `.gitignore` files (`deps/jemalloc/.gitignore` ignores `configure`,
  which the build needs). `redis-update.sh` therefore stages every file with `git add --force`.
  `redis-verify.sh` reports a released file missing from the git index as `untracked:`.

## License

Redis 8 is available under RSALv2, SSPLv1 or AGPLv3 (`source/LICENSE.txt`). Redis 7.2 and older were
BSD-3. Thermis uses it unmodified and internally. **Tell the company's legal team about the license
before this goes to production.**

## Verify

```bash
bash scripts/vendor/redis-verify.sh              # offline: source/ == redis.sha256sums / redis.executables
bash scripts/vendor/redis-verify.sh --upstream   # also: those lists == the official tarball in redis.lock
bash scripts/vendor/redis-vendor.test.sh         # tests of the two scripts
```

The offline check alone cannot tell a change to a file together with its line in
`redis.sha256sums` from the real release. `--upstream` downloads the release named in `redis.lock`
and checks the lists against it. CI runs it on every push.

## Upgrade

1. Take the SHA-256 of `redis-<version>.tar.gz` from the README of
   [redis/redis-hashes](https://github.com/redis/redis-hashes).
2. Run the import. It downloads `https://download.redis.io/releases/redis-<version>.tar.gz` and
   refuses another hash. If anything fails, `infra/redis/` stays as it was.

   ```bash
   bash scripts/vendor/redis-update.sh <version> <sha256>
   ```
3. Run `redis-verify.sh`. Review the diff (release notes: `source/00-RELEASENOTES`), then rebuild and
   test the image (`docker compose --profile redis build redis`).
