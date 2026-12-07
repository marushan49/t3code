# marushan49 fork

Own build of T3 Code from this fork, kept current with `pingdotgg/t3code`.

| Host         | Role                                            | Address                      |
| ------------ | ----------------------------------------------- | ---------------------------- |
| aip-worker-1 | server, merges upstream daily and pushes `main` | `http://100.89.155.169:3773` |
| aip-worker-2 | server                                          | `http://100.89.135.216:3773` |
| zotac        | server                                          | `http://100.76.77.158:3773`  |
| macbook      | desktop app built from this fork                |                              |

Servers listen only on their NordVPN meshnet IP.

## Update flow

`fork/t3code-fork-update` runs from a systemd user timer at about 04:30:

- `sync-and-update` (aip-worker-1): merge `upstream/main` into `main`, push, rebuild, restart.
- `update` (other hosts, timer at 05:30): fast-forward to `origin/main`, rebuild if the commit changed, restart.

A merge conflict stops the sync and is logged in `~/.local/state/t3code-fork/update.log`; resolve it in a normal checkout and push.

Deploy checkout: `~/.local/share/t3code-fork/src`. Build uses Vite+ (`~/.local/share/vite-plus`, installed with `VP_NODE_MANAGER=no`) through `pandaos-build-scheduler`.

## Set up a host

```sh
T3FORK_HOST=<meshnet-ip> t3code-fork-update install-service
t3code-fork-update update
node ~/.local/share/t3code-fork/src/apps/server/dist/bin.mjs pair
```

Keep own changes in small commits on `main` so upstream merges stay clean.
