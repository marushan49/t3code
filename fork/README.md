# marushan49 fork

Own build of T3 Code from this fork, kept current with `pingdotgg/t3code`.

| Host         | Role                                            | Address                       |
| ------------ | ----------------------------------------------- | ----------------------------- |
| aip-worker-1 | server, merges upstream daily and pushes `main` | `http://100.89.155.169:41773` |
| aip-worker-2 | server                                          | `http://100.89.135.216:41773` |
| zotac        | server                                          | `http://100.76.77.158:41773`  |
| macbook      | desktop app built from this fork                |                               |

Servers listen only on their NordVPN meshnet IP, on port 41773 because the worker firewalls allow 41000-41999 on `nordlynx`.

## Update flow

`fork/t3code-fork-update` runs from a systemd user timer at about 04:30:

- `sync-and-update` (aip-worker-1): merge `upstream/main` and every open upstream PR listed in `fork/upstream-prs` into `main`, push, rebuild, restart.
- `update` (zotac, timer at 05:00): fast-forward to `origin/main`, rebuild if the commit changed, restart.
- aip-worker-2 does not build. Both workers are linux-arm64 with the same Node, so aip-worker-1 copies its finished tree there with rsync and restarts the service (`T3FORK_SHARE_TO=aip-worker-2` in its update unit). aip-worker-2 cannot reach aip-worker-1 over SSH, so the copy is pushed, not pulled.

A conflict with `upstream/main` stops the sync; a conflict with a listed PR skips only that PR. Both are logged in `~/.local/state/t3code-fork/update.log`; resolve them in a normal checkout and push. Remove a PR from `fork/upstream-prs` once upstream merges it.

`fork/upstream-prs` carries [#34534 host extensions](https://github.com/pingdotgg/t3code/pull/34534). [#40222 replaceable plugins](https://github.com/pingdotgg/t3code/pull/40222) is not listed: on 2026-12-08 it conflicted with `main` in 310 files.

Deploy checkout: `~/.local/share/t3code-fork/src`. Build uses Vite+ (`~/.local/share/vite-plus`, installed with `VP_NODE_MANAGER=no`) through `pandaos-build-scheduler`.

## Set up a host

```sh
T3FORK_HOST=<meshnet-ip> t3code-fork-update install-service
t3code-fork-update update
node ~/.local/share/t3code-fork/src/apps/server/dist/bin.mjs pair
```

Keep own changes in small commits on `main` so upstream merges stay clean.
