# @pop-e2e/load-tests

Plays a real scheduled Jollity game on previewnet or paseo-next-v2 with N bots that act as phones, to find how many players a game carries and which part fails first: the People chain, its statement store, the RPC path or light-client peers in front of it, or Asset Hub.

Every bot is a phone: a lite person with a wallet of its own, whose own `truapi-host signing-host` runs the deployed Jollity app's lib (`apps/jollity-app/lib`) and, from the game's alarm on, the deployed Jollity worker (`apps/jollity-worker`) beside it. The harness stands in for the person, who taps Register and, in the game, Person on each co-player whose video they see, and for the browser (WebRTC through werift, no DOM). The runner signs nothing for the bots.

## Running it in CI

**Actions → Load test → Run workflow**:

| Input | What it sets |
|---|---|
| `network` | previewnet or paseo-next-v2 |
| `players` | bots in the game, up to 5000 |
| `bots_per_machine` | bots one parity-large machine (c2d-highcpu-32: 32 vCPU, 64 GB) runs; empty for the default: 110 bots, each playing video and running the worker (see [Video](#video)) |
| `game_at` | the play time of the game to join; empty joins the closest scheduled one |
| `signup_window` | minutes before the registration's end, less a 30 s margin, over which the bots tap Register (default 4) |
| `chain_backend` | how the bots' truapi-host connects to People: `rpc` (default) or `light-client`, its embedded smoldot |
| `host_log` | truapi-host's log level; `debug` records why each connection ended. With `light-client`, `--light-debug <n>` in `args` has bots `--lite-from`..`--lite-from`+n-1 also log their light client's network at debug: each light request and its error, each peer the client drops and why, each statement link and broadcast. That is tens of MB a bot per game, so keep n to 10 or 20; the first n bots fall on n different machines |
| `args` | more CLI options, such as `--stay 600`; changing `--seed` or `--lite-from` plays other lite bots |
| `people_only` | runs `load people --players <players>` alone, on one parity-large for up to 12 h, to make lite bots `--lite-from`.. lite people (see [Lite people](#lite-people)); a rerun continues where the last one stopped, and a game run on the same network doesn't wait for it |
| `start_at` | a UTC time at which the run starts its work; the target game is checked against the chain's schedule at once |

A game run has five parts:

- **`plan`** picks the run's game once (`load target`): `game_at`, or else the game in registration, or else the next one scheduled. It fails at once when the sign-up machines' start-up and the tap window don't fit before that game's registration ends, naming the next game that leaves enough time.
- **`signup · machine N`**, one per `bots_per_machine` bots, starts each bot's truapi-host at a tap time spread uniformly over the `signup_window` before the registration ends, or over what is left of it when the machine starts late (its summary says how much); the app binds the bot's game account to its lite person, links its name and signs it up, as a phone does (`load signup`).
- **`phones · machine N`** waits until its bots are signed up to the plan's game, so bots another run signed up to an earlier game don't take it there, then starts each bot's truapi-host at the game's alarm, 60 s before it, and runs the game, its report and the payoff (`load host`, see [Phones](#phones)).
- **`chain`** signs nothing: it follows the game's blocks and reads from the chain what the bots did (`load chain`, see [Reading the results](#reading-the-results)). When it fails, it cancels the rest of the run; a run that `plan` or `wait` refused stays failed.
- **`summary`** merges every machine's result: the messages table, and one section with the bots' sign-up taps, what their apps saw in the game and after it, and the chain's read of the same game. It notes when the network serves an app commit other than the pin: previewnet serves individuality-apps' latest `Deploy main`, paseo-next-v2's `dim2.paseo` its latest daily `Release`.

Two limits outside the test decide what a run can show:

- previewnet's People node accepts 500 RPC connections in total (HTTP 429 beyond) and a bot needs about one, so a previewnet run above about 400 bots measures that limit: https://github.com/paritytech/preview-net-v1/issues/191
- paseo-next-v2's collators take about 500 light clients at once, each client taking a slot on every collator, so a light-client run above that measures this limit: https://github.com/paritytech/devops/issues/5871

## What runs the app's code

The bots run the Jollity app's own code from [individuality-apps](https://github.com/paritytech/individuality-apps), at the commit the root `package.json` pins the app packages to (`pnpm.overrides`). `app/prepare.sh` checks the app out at that commit, in `packages/load-tests/.app` (or `APP_ROOT`), and installs its own dependencies from its lockfile; each bot's host loads the app's lib from there. `src/phone/app-exports.ts` lists every app module and name the harness loads; `pnpm app:check` (Bun, after `prepare.sh`, in CI and before each machine's bots start) fails naming any the checkout lacks. The runner itself uses the pinned packages (`pnpm.overrides`, `*` in this package) for its chain reads. The pins of `product-sdk-individuality` and `product-sdk-nfts` follow the versions those packages declare; `src/app-pins.test.ts` fails when they drift.

- **Lite people**: `truapi-host attest`, the host's own attestation through the stack's identity backend (DUB), as chain-tests runs it; it also registers the bot's lite username.
- **Sign-up**: the app's `getGameSource()` in the bot's host, its background bind and name link, and `register()`, the Register tap (`src/phone/signup-ghost.ts`).
- **Game, report and payoff**: the app's game screen, report outbox, prize draw and collectables, as below under [Phones](#phones).
- **Worker**: the app's chat worker, the product's second executable, as the bundle the app's deploy publishes: `load host` builds it for the run's network before its bots start (`npm run build:chat` with the deploy's `NEXT_PUBLIC_NETWORK_NAME` and `PRODUCT_DOTNS`, without its Sentry DSNs), see [Phones](#phones).
- **Chain reads**: which game to join, its schedule, the bots' rows, draws and eligibility come from the app's chain engine (`@jollity/game-chain`); the bots' NFT credits from `getClaims` of the nfts SDK, counted with `gameCredits` of `@individuality/game-outcome`.

## How a bot signals

A bot signals through the statement transport the app's own game source builds (`source.signalling`), over the bot's host's statement store. The run counts the room's statements where the app's transport puts them, on the statement store of the truapi client the app's own copy of `@parity/product-sdk-host` holds (`src/phone/statements.ts`), the copy resolved from the app checkout: a second copy keeps a client of its own, which the app never uses. A phone whose app opened and counted no subscription fails the run. It counts proofs and submits with their round trip, each accepted statement due to its bot recipients, and every statement a room subscription delivers from another bot. A hello a bot's store accepts is due to each of its bot co-players, and a statement under a co-player's inbox to that co-player alone; a real player's statements don't count. A bot has one statement per channel, so a newer one can replace a statement before it reaches a co-player; it carries what the replaced one did, so a co-player that receives a statement counts every earlier one of that channel as delivered too. A receiver measures latency from the time its expiry was stamped with.

## Video

A bot's mesh opens real WebRTC peer connections with [werift](https://github.com/shinyoshiaki/werift-webrtc), which runs in the bun script inside truapi-host. Each link is set up as the app's mesh (`lib/webrtc/mesh.ts`) sets it up, and recovered on the app's supervisor timings (`lib/webrtc/supervisor-timing.ts`):

- The lower account offers a data-channel-only description over the same statement transport, and candidates gathered after it trickle the same way. The app's `"data"` channel comes with it.
- Once the channel opens, the offerer adds video and sends a full-SDP offer down the channel's renegotiation lane (`encodeChannelMessage` and `PeerConnectionSignal` from statement-core); the answer comes back the same way.
- The camera goes to the first round's group from the room's opening. Co-players of the second round are linked during the pre-connect too, on standby (`replaceTrack(null)`); when the first round ends, the camera goes to the second round's group and links with no round left close.
- The camera is `media/clip.h264`: H.264 Constrained Baseline (`42e01f`, `packetization-mode=1`), 360×360 at 24 fps, about 290 kbps, an IDR every 2 s, looped. The same packets go to every active link. A PLI, or the app's keyframe request on the channel, gets the clip's next IDR. `pnpm clip` writes the clip again with ffmpeg.
- The bots list H.264 first and VP8 after it, as the app keeps the browser's other codecs after H.264. Two bots always send each other H.264. A link to a player that answers or offers VP8 first, such as an Android emulator whose H.264 encoder doesn't start, sends `media/clip.ivf`: the same picture in VP8, about 300 kbps, a keyframe every 2 s, with a running PictureID (`pnpm clip:vp8`). That camera starts with the first such link and counts with the real players.
- A receiver counts packets, frames (marker bits), keyframes and sequence gaps without decoding, and sends a PLI when no keyframe has arrived since the camera came on or a loss persists.
- ICE uses the app's six STUN servers (`--stun` changes them, `--stun ""` uses none) and policy `all`; relay-only bots (`--relay-bots`, or `--relay` for every bot) allow relay candidates only.

**TURN.** The app fetches its TURN credentials itself (`lib/webrtc/ice.ts`, `lib/host/turn-proof.ts`): its warm-up when the alarm opens it, then the mesh's own fetch, the ring proof made by the bot's host and posted to the network's issuer. `--turn-bots <n>` (in the workflow's `args`) gives TURN to bots `--lite-from`..`--lite-from + n - 1` only; the others still fetch, as their app does, but use the app's STUN servers alone. Each video link takes three of the TURN server's relay ports per side with TURN, so a mixed game leaves the ports to real players. `--relay-bots <n>` (default 0, at most `--turn-bots`) makes the first n of those relay-only, as a phone on a mobile network where only TURN works. The video table then has a row per side of each split, with TURN and without, relay-only and free, and counts each link's path as the app does: relay when either end of its selected candidate pair is a relay candidate, else direct.

A video bot sends and receives about 1.5 Mbit/s of video each way, 1.6 with packet headers. A parity-large machine has 32 Gbps, about 7 Gbps of it per runner to external IPs, so CPU and memory decide how many bots fit, not the network. In game 352, 400 light-client bots, each its own truapi-host, took 2.8% of a core and 147 MB each on one parity-large, about 59 of its 64 GB. In game 354, video bots on the light client took 11.8% of a core and 197 MB each: 250 of them used 29.5 of the 32 vCPU and their cameras skipped 11.2% of frames. With the worker beside the app, game 472 on previewnet, 50 bots on one parity-large with their claims landing, took 11.3% of a core and 344 MB per bot over the game (host 0.5% / 32 MB, app 9.3% / 199 MB, worker 1.4% / 112 MB), and 2.3% of a core with a 375 MB peak after it, while the workers claimed and their log readers ran (worker 1.2% / 167 MB), against 9.5% and 232 MB in two earlier previewnet runs of 50 bots without the worker: memory, not CPU, now decides, at its after-game peak. So the workflow puts 110 bots on each parity-large, about 41 of its 64 GB and 12 of its 32 vCPU, leaving room for the bun heaps to grow with denser rooms; recalibrate from the messages table's **Host CPU / RSS per bot** after a run. The summary gets a **Video on …** table:

- **Links up / attempted**: links up when the game ended, as the messages table counts them; **With video, by codec sent**: links whose video renegotiation completed, by the codec the bot sends on them. Each link counts once per side. **Bots with video**: bots that got a keyframe from every bot co-player each time its camera came on for them. Only links and streams between bots count here and in the findings, as deliveries do; a row **to real players** shows the bots' links and streams to real players in their groups, and the notes their links up, without judging them.
- **Connect**: room open to the channel opening; **Candidate types**: the local candidate of each connected link's selected pair (`host`, `srflx`, `prflx`, `relay`). **Candidates gathered / received**: every link's own candidates and its co-player's, by type. A failed link's finding lists the candidates it had, and ICE candidate errors (701 for a TURN server that didn't answer) are a finding of their own.
- **First frame**: camera on (room open, or the second round's start) to the first whole keyframe.
- **Frames received / expected**: frames that arrived in the window against 24 per second of every stream's camera-on time after its video was negotiated. **Loss** is sequence gaps; **kbps per stream** is received payload over camera-on time.
- **PLI sent / received, IDRs forced**, and **Bots with TURN servers, by their links' path**: bots that had TURN servers when their room opened, by the path of their links to bots that came up: `relay` when any used a TURN relay, else `direct`, else `unknown`, and `no link up` when none came up. The TURN notes list every credential request by outcome (`ok`, or the issuer's cause and HTTP status), and the issuer's answer time. TURN servers that didn't return a relay candidate for a link are a finding above 5% of the expected relay candidates; the finding also shows the links up, the bots with video, and the bots with TURN servers by path, since a link on a direct path doesn't use a relay.

A 500-bot video run on previewnet takes the lite bots made once with `load people --players 500`, then the workflow with `network: previewnet`, `players: 500`: 4 parity-large machines.

## Reading the results

The chain job sends nothing, and reads instead, each read bounded:

- **On chain**: the bots in `Game.Players` once registration ended, their reports counted (`sent_report`) at the last block read while the game took reports, and the bots whose `Score.Participants` names the game as their last attended one after it ended. A shortfall in sign-ups or reports fails the run.
- **Prize draw**: the bots' tickets and wins once the draws have winners, and how many of those prizes are claimed within 10 minutes (`Airdrop.Winners` loses a winner when it claims); an unclaimed prize fails the run, since the app claims one it won by itself.
- **NFT credits**: the credits the game awarded the bots, those with a root on Asset Hub, and how many are claimed within 15 minutes after the game, by whoever claims them: the Jollity worker after the collectables' Continue, or the stash. Claimed credits come from `NftClaims.ClaimedLeaves`, which outlives an award block's tree.

The summary's **Phones** section sums every machine's sections, whatever fields they carry: the sign-up taps (`signup.n<players>.shard<i>.json`), the apps' game (`phones` of each `host.n<players>.shard<i>.json`) and what came after it (`payoff`), each as counts by outcome and p50 / p95 / max times, next to the chain's lines above.

**Blocks by phase** has one row per game state the People chain executed in: Registration, Shuffle, Reporting and PlayerProcess. A block counts in the state its previous block left the game in, so the block that ends a state counts with it. Blocks before the run's game and after it don't count. The run reads every finalized block once, at its hash.

- **Block time** is the time between consecutive blocks as the run's RPC node imported them. The chain's own timestamps can't give it: they follow the relay chain's slots, which consecutive blocks share.
- **Max normal %** is the normal-class weight over the normal-class limit, by ref time and proof size; **Max mandatory %** is the mandatory class over the block's limit, which on paseo-next-v2 includes the game's own processing.
- **Max KB** is the extrinsics' encoded size; **Max PoV KB**, on previewnet only, is the proof size the node reports with `dev_getBlockStats`.
- **Max unincluded** is `ParachainSystem.UnincludedSegment`: blocks the relay chain hasn't included yet.
- **Max credit trees** is the NFT credit trees waiting to be built, at most 8. A block builds one, so 8 waiting doesn't reject anything by itself: a report fails with `CreditCapacityExhausted` only when its credits don't fit the room left, and player processing waits while room is low.
- **Max finality lag** is how many blocks the best block was ahead when a block was finalized.
- **Collator 1 block ends**, on previewnet only, counts why building each block ended, from the collator's public log. When the log can't be read, the **Notes** list at the end says so, along with blocks or PoV sizes the run couldn't read.

**Game processing** shows the shuffle's work without its wait for the game date, the blocks from the end of reporting to `GameEnded`, and the heaviest step. Where the runtime runs the game's steps as calls, that is the step call's weight over the step budget, half the normal class's `max_extrinsic`; otherwise it is the mandatory class's share of a block's ref time.

The run fails when `GameEnded` is later than the report end plus `player_process`. A **Capacity** line under the findings lists blocks whose normal class reached 90% and blocks after which 8 credit trees were waiting; these don't fail the run.

The **Phone messages** table has one row per run:

- **Delivery p50 / p95 / p99** and **Lost** are what the players see; the run fails above 2 s at p95 or 1% lost.
- **Submit p95** is the statement submit round trip through truapi-host.
- **Host CPU / RSS per bot** is what a phone costs its machine over the game: its truapi-host, the app's script and the worker's together; **Of it: host · app · worker** splits it by process. **After the game** is the same from the game's end until the workers leave (the payoff, the worker's claims and its log reads), with the peak RSS of 15 s samples.
- **Client lag p99** is a machine's runner event-loop delay. Above 250 ms, or when a machine sent no result or started after the alarm, the verdict is `inconclusive`: the load, not the target, fell behind.
- **Node submit avg** and **Node CPU cores** need `--metrics` with the People nodes' Prometheus endpoints, which a live network doesn't expose; they show `–` in CI.
- **Findings** list what failed: subscriptions the node ended (a subscriber that falls 128 statements behind is dropped), submits not accepted, links not up when the game ended, truapi-host processes that exited with an error.

`summary.json` and the per-machine files contain the full counts and histograms.

## Lite people

Each bot has a wallet of its own, the one truapi-host derives for host `<index>`: its identity account (`peopl.<tld>` product account 0) is the lite person, its game account (`dim2.<tld>` account 1, the app's `signupAccountIndex()`) plays. Bots start at index 100000 on previewnet and 120000 on paseo-next-v2 (`--lite-from`), where the bots below 120000 were bound to account 0, which the app no longer plays.

`load people --players <n>` makes bots `--lite-from`..+n lite people the way a phone becomes one: `truapi-host attest` with the bot's wallet, through DUB, which attests its identity account, registers a lite username and waits until the lite key is a ring member. DUB registers about 4.5 names a minute (its dotNS lane writes 3 per Asset Hub batch) and truapi-host waits 2 min for a name, so `--attest-concurrency` defaults to 3, and the run prints the time to expect: about 7 h for 2,000 bots. An attest the CLI stopped waiting on counts as pending, since DUB still finishes it; the run then reads the chain until every bot not refused is in a ring root. The summary gives each attest's time, the pending ones, the 429s and the other failures by error. It reads which bots are lite people already, so a rerun, also of an interrupted run, attests only the rest, and nothing is stored: a bot's keys follow from `--seed`, the network and its index alone, so the seed and the index range are all there is to keep. Changing the seed makes new lite people, and a lite person can't be removed. truapi-host connects to DUB only through `STACK` or `NETWORK`, so `people` takes `--rpc` only with `STACK`.

## Phones

Each bot's truapi-host starts when the app's alarm would open it, 60 s before the game (`joinAtMs`; the CLI host's own alarm never rings), and runs the deployed app's lib (`src/phone/game.ts`):

- the home screen (`app/page.tsx`): `getGameSource`, the open probe and the registered player's pre-game probes, the TURN warm-up, the store calibration and the draw schedule; in the waiting room, once a probe finds the host answering, the app's network check (`lib/webrtc/waiting-network-check.ts`, on a throwaway werift connection with the bot's ICE setup) and path probe, again 15 s before the handover; then the handover (`homeHandover`) once the check allows it;
- the game screen: `gameView` every 2.5 s until it resolves (or, past reporting, the report's status sends the phone on), the handover probe, the round probes on the app's own schedule and stuck-host evidence, statement traffic included (`lib/chain-health.ts`, `lib/use-chain-health-card.ts`), the mesh on the app's statement transport, the stored books' read and saves (`lib/game-votes.ts`), and the turn books (`lib/turn-books.ts`), which seal each turn's untapped co-players NotPerson;
- the person: when a co-player's video decodes in the bot's open turn, the person taps Person on that tile after `PERSON_TAP_DELAY_MS` (1 to 4 s, uniform), through the app's tap (`lib/round-vote.ts`, only on a tile the app takes a tap on) and the Accept gesture over the link (`lib/webrtc/gesture.ts`);
- the report: the app's verdicts (`lib/evidence-projection.ts`), with a real player's NotPerson turned to Person (Known differences), auto-confirmed 7 s after every verdict is in, at the latest 3 s before `report_ends` (`lib/report-outbox.ts`), sent and retried as the app does (`lib/report-retry.ts`); then the payoff (`src/phone/payoff.ts`): the prize draw with its name reads and automatic claim, and the collectables' Continue, until `--stay` (default 480 s) after the game's play.

**The worker.** Each bot's host runs as `--execution-kind worker` with the worker's bundle as its script (`src/phone/worker-ghost.ts`), which starts the app as a second script on the same host (`src/phone/game-ghost.ts`): each has its own connection, and both reach the host's one storage, as a phone's app and worker do. The CLI host keeps a product's storage in memory per process, so the app and the worker in two hosts on one base path would neither see each other's writes nor keep them: the worker would never read the credits the app's Continue marks pocketed. The worker posts its cards in the CLI host's in-memory chat, books its notifications, keeps a TURN pass for the app around the registered game, polls the chain, and claims as NFTs the credits the app pocketed, one at a time.

When a phone runs its worker is up to its host, which starts one on demand; the run assumes the worker runs from the app's open at the alarm until `--worker-stay` (default 300 s) after the app is put away, long enough for its claims to land. The worker claims one credit at a time, about one every 7 s with 50 bots on previewnet: in game 467 a bot's 9 or 10 credits landed within 75 s of the collectables' Continue, before the app was put away. It claims the oldest credit first, and a credit no Continue held waits a day, so a backlog of the bots' older credits comes first once it is a day old: at that rate, 40 credits a bot take under 5 minutes, which the app's stay and `--worker-stay` still cover.

The room's window, the phones' leave and the alarm come from the chain's timing of the game (`gameDuration`) and the app's connection stage (`CONNECTION_STAGE_DURATION`). Each machine's result has `phones` (opens, the handover and the waiting room's checks, probes by where and outcome, TURN outcomes, the live view, calibrations, the person's taps, the report's end, latency and attempts, the verdicts filed, and phones that counted no subscription or ended on an error), `payoff`, `worker` and `missingResults`: phones that wrote no result. A phone writes its result even when it is cut off 30 s after its leave.

`worker` counts, from the worker's log in host storage (read with the app's `lib/debug/worker-evidence.ts` by a short script of its own on the same host, `src/phone/worker-log.ts`, since a second copy of the host SDK in the worker's process stalls the worker's calls), its console and the CLI host's chat transcript: the bundle's load, its NFT claims (`landed`, `already claimed`, each failed send by error, `gave up`, the host's answers to the PGAS allowance ask, and why minting waited), the prize claims it sent from the chat, the won prizes its poll saw claimed on chain by anyone (`seenClaimedOnChain`), the chat messages it posted by type, the TURN passes it stored, its chain poll's heartbeats and failures, the notifications it had booked, its other errors, workers whose log may have lost lines before they were read (`logGap`), and workers that wrote no result (`missing`). The summary sets the claims that landed against the credits the apps pocketed; the chain's **NFT credits** line counts every claim of the bots' credits.

## Known differences from the app

What the bots still do differently from a phone running the Jollity app and its host:

- **Votes**: a bot's mesh's decoded keyframes stand in for the frames the app's tiles present.
- **Taps (assumption)**: the person taps Person on every co-player whose video they see, once per turn, 1 to 4 s (uniform, `PERSON_TAP_DELAY_MS`) after it first decodes in that turn; they never tap NotPerson or ban. On the confirm screen they change one kind of verdict: a co-player outside the run's bots (a real player, a full person among them) whom the app files NotPerson, for a no-video tile or for a tie in the turns' taps, they turn to Person with the screen's own tap (the app's `override` event) where the app takes it, so load bots don't cost real players attendance. No person does this: they don't know who is a bot. The summary marks a real player's verdicts `real player flipped`, or `real player` where the bot left the app's verdict. `botKeys` holds the run's own bots, so another run's bots in the same game would count as real players. Verdicts on the run's bots stay as the app files them. How real people tap is not recorded.
- **Waiting room**: the camera counts as live at once, and the bot's werift connection gathers in place of the browser's for the network check; the check doesn't re-run on network changes or a return to the foreground.
- **Claim outcome**: the automatic claim's outcome is read from the app's debug log line (`lib/draw/auto-claim.ts`), the only place the app reports it.
- **Link recovery**: the app's media-stall heals and away marks aren't modelled, and a bot's links keep the ICE servers they opened with (the app hands late TURN credentials to its links).
- **Worker**: the worker runs in the CLI host's bun runner, not a phone's worker context, and its chat is the CLI host's in-memory one, which renders nothing and takes no taps. Its host serves the app as a worker execution too, which only allows the chat, Pocket, funding and scanner calls the app never makes: no path of the app's lib branches on them. If the worker's script itself dies, its host ends with it and takes the app's connection down: the run counts a failed host and may miss that phone's result. The sign-up's hosts run no worker.

## Running it locally

Set `NETWORK` (or `STACK`) as for the chain-tests. `signup` and `host` need the app checkout (`pnpm app`), `truapi-host` at the version `chain-tests` pins (or `TRUAPI_HOST_BIN`) and `bun` on `PATH`, and `host` builds the worker in the checkout with `npm`; `TRUAPI_CHAIN_BACKEND=light-client` runs the hosts on their light client, on a built-in network only, without `STACK`:

```bash
cd packages/load-tests
pnpm app
NETWORK=paseo-next-v2 pnpm load target
NETWORK=paseo-next-v2 pnpm load signup --players 30 --game-at <play time>
NETWORK=paseo-next-v2 pnpm load host --players 30 --game-at <play time>
NETWORK=paseo-next-v2 pnpm load chain --players 30 --game-at <play time>
```

Run the three game commands side by side; each waits for the game. `--shard i/n` splits the bots of `signup` and `host` over machines, and `summary --out <dir>` merges their result files. With `--rpc` alone, `chain`, `people` and `target` read the chain through previewnet's descriptors; when the node's runtime differs from previewnet's, reads fail with `Incompatible runtime entry`, and `--network paseo-next-v2` picks that network's descriptors. `signup` and `host` don't take `--rpc`: truapi-host connects to chains only through a stack descriptor.

To run video bots on one machine, turn STUN off and put every link on the loopback address with `--ice-address 127.0.0.1 --stun ""`. Without it each link binds a socket on every interface, and on a Mac with VPN interfaces closing those sockets takes minutes.

## How many light clients a node takes

`pnpm light-slots <in-peers-light> <nodes> <clients>` starts a local dev chain of 1 to 6 `polkadot` nodes from `PATH`, each with that `--in-peers-light` and listed as a bootnode, connects that many light clients, each its own smoldot, and prints how many got a peer and how many peers each has:

```bash
pnpm --filter @pop-e2e/load-tests light-slots 50 2 80
```
