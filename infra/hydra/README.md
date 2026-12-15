# Hydra source (infra/hydra)

Thermis builds its Ory Hydra image (`infra/docker/hydra.Dockerfile`, services `hydra-migrate`,
`hydra` and `hydra-janitor` in `infra/docker/docker-compose.yml`) from the copy in this folder, not
from `oryd/hydra` on Docker Hub. Images are kept in the company's Harbor registry. The copy is kept
here so that the image can be rebuilt at any time without GitHub, the Go module proxy or Docker Hub.
It is a copy only: Hydra's code is not changed.

| Path | What |
|---|---|
| `source/` | Hydra's tag `v<version>` from GitHub, unpacked as is (without its top-level `hydra-<version>/` folder), plus `vendor/`: every Go module the build needs (`go mod vendor`) |
| `hydra.lock` | Version, tag commit, archive URL, SHA-256 of the archive at import time (informational), Go image used for `go mod vendor`, import date |
| `hydra.sha256sums` | SHA-256 of every file in `source/`, `vendor/` included |
| `hydra.executables` | Files that are executable in the tag (git index mode `100755`) |
| `hydra.yml`, `hydra.env.example` | Thermis' own Hydra configuration (not part of the copy) |

## Windows: long paths

Eight test snapshots under `source/oauth2/.snapshots/` have names of about 200 characters. With a
usual repo location (`C:\Users\<name>\Documents\…`) their full path passes the Windows limit of 260
characters, and git cannot write them. Turn on long paths once per clone:

```bash
git config core.longpaths true                     # an existing clone, then: git checkout -- infra/hydra
git clone -c core.longpaths=true <url> thermis     # a new clone
```

`hydra-update.sh`, `hydra-verify.sh` and `scripts/loadtest/wsl/setup.sh` stop with this command when
the setting is off. Linux servers and CI are not affected.

## Rules

- **Never edit `source/` by hand.** `scripts/vendor/hydra-verify.sh` (run by CI and by the image
  build) fails on any changed, missing or extra file, `vendor/` included, and on a wrong executable
  bit. `go build` itself does not check `vendor/` against `go.sum`; this check does.
- `.gitattributes` keeps `source/` byte for byte on every OS: `-text eol=lf`. The `eol=lf` matters:
  some modules in `vendor/` carry their own `.gitattributes` (`* text=auto` in go-toml), which
  overrides `-text`, and without an `eol` these files would check out with CRLF on Windows.
- The tag carries its own `.gitignore` files. `hydra-update.sh` therefore stages every file with
  `git add --force`. `hydra-verify.sh` reports a file missing from the git index as `untracked:`.
- The tests in `source/` contain about a thousand fake keys and tokens. `.gitleaks.toml` has one
  exception for this folder, limited to the rules `generic-api-key`, `jwt` and `private-key`.

## Build

`docker compose build hydra` (or `docker build -f infra/docker/hydra.Dockerfile .`) verifies the copy
and compiles it without network access. Measured on 2026-12-15 (WSL, 4 CPUs): about 5½ minutes for a
first build, of which the compile step is about 2¼ minutes. With 2 CPUs the compile takes about
3 minutes and peaks at about 2 GB of memory. Later builds reuse Docker's cache. The image is about
74 MB, like `oryd/hydra`.

## License

Ory Hydra is licensed under Apache 2.0 (`source/LICENSE`). The modules in `vendor/` keep their own
license files.

## Verify

```bash
bash scripts/vendor/hydra-verify.sh              # offline: source/ == hydra.sha256sums / hydra.executables
bash scripts/vendor/hydra-verify.sh --upstream   # also: those lists == the tag + Go modules (needs Docker)
bash scripts/vendor/hydra-vendor.test.sh         # tests of the scripts
```

The offline check alone cannot tell a change to a file together with its line in
`hydra.sha256sums` from the real tag. `--upstream` imports the tag commit named in `hydra.lock` again,
runs `go mod vendor` with the Go image named there, and checks the lists against the result. CI runs
it on every push.

## Upgrade

Ory publishes checksums for its binaries only, not for the source. The anchor is the tag's commit:
GitHub writes it into the header of the tag archive, and `hydra-update.sh` refuses an archive with
another commit.

1. Look up the commit of tag `v<version>` (for an annotated tag, the commit the tag object points to):

   ```bash
   git ls-remote https://github.com/ory/hydra 'refs/tags/v<version>^{}'
   ```
2. Run the import. It needs Docker (`go mod vendor` runs in `HYDRA_GO_IMAGE`, default
   `golang:1.26.12-alpine3.25`) and network. Set the company's Go proxy first if required
   (`GOPROXY`, `HTTPS_PROXY`, …; they are passed on to the container). Every module is checked
   against `go.sum`, so a proxy cannot slip in other code. If anything fails, `source/` and the lists
   stay as they were.

   ```bash
   bash scripts/vendor/hydra-update.sh <version> <commit>
   # from Git Bash on Windows, with Docker inside WSL:
   HYDRA_DOCKER="wsl -e docker" bash scripts/vendor/hydra-update.sh <version> <commit>
   ```
3. Run `hydra-verify.sh` and `--upstream`. Review the diff (`source/CHANGELOG.md`,
   `source/UPGRADE.md`), update the Go image in `infra/docker/hydra.Dockerfile` if `go.mod` needs a
   newer Go, then rebuild and test the image (`docker compose build hydra`).
