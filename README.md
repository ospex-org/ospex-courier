# ospex-courier

The Ospex courier: one small web program with a database and, from the sender's build on, a key. It takes signed
orders over HTTP and writes each one down; serves the book, best price for the bettor first; checks a bet and the
quotes it would fill against one block of the chain; sends one Cross per bet to the matching contract through the
relay, paying the gas; and writes down what happened, one line per event. Nothing in it runs on a schedule.

It decides which signed orders are paired, in what order, and when. It decides nothing about a bet's terms: the
contract checks every signed value, and the relay passes the call through unread.

## This build

The fifth build: the sender. A bet the check finds ready is sent: the courier signs one transaction for it, a Cross
to the relay built from the orders the check verified, at a nonce, gas and fees it chose and checked, and hands it to
the node once. Before it signs, it holds its key's count of transactions at the final block against its own records;
just before the hand-off, under the same locks a stop takes, it looks for a stop of the bet or of any quote listed,
and a stop found there keeps the transaction from the node. The lane holds the bet until the chain shows what became
of the transaction at a final block, read by its hash: confirmed, reverted, expired unmined or replaced, never by a
timer. The record says which, with the bet's total filled at that block and one next step (`docs/API.md`, part 3a).
A process that stops at any point never signs or sends for that bet again. A database restored from an older copy
is held whole: the operator's command records the restore before any courier starts on it, and nothing is reserved,
signed or handed off on it after (below).

On the fourth build's, the check of a bet. A bet admitted waits its turn in one lane, the lane of the courier's key; one
process owns the lane at a time, taken at its start, and checks one bet at a time in the order the bets were
recorded. At its turn the courier reads the chain at one block named by its hash and judges the bet there: its own
standing, in the door's order; the quotes on the other side that meet its price, walked in the published order
(`docs/FILL_PRIORITY.md`), with what each wallet would actually be pulled, net of what the account already holds on
the market; then the exact call it would send, run at that block, its gas, and a comparison of its own working with
the contract's. Each outcome is written: ready, refused with a code and a sentence, or lapsed.

On the third build's, the stop. An account, or the agent of its current grant, signs one message that names orders of
the account by hash and posts it (`POST /v1/stops`); from the moment the courier writes it down those orders are
carried for no fill: a quote is listed for no bet, and a bet waiting its turn is not sent. With an order's signed
original beside its hash, the message stops an order the courier has never seen, so a post still on its way is
refused when it arrives. A stop is permanent for its hash. The wire contract, the door's and the stop's, is
`docs/API.md`.

On the second build's, orders in: the door (`POST /v1/orders`) takes a signed order under a role, runs its
checks in order, and records what it admits, each outcome a line; the book's quotes are served, a page a side, in
the fill-priority order (`docs/FILL_PRIORITY.md`); the two budgets of admitted requests; the game rule against the
published list; the hash lock; the mark of expired quotes against the final block; and the cost of the book's scan
measured against the plan's three books in both maintenance states (`docs/COST.md`), with the table's maintenance
settings set from the measurement. And on the first build's: the repository, the settings, the schema, the
start-up against the set read from a signpost, the local chain rig and the proxy, the runs and the status address,
what a node does with a block's hash and with an override, and the store's TLS check. What it does not yet do is
listed on its own status address under `notYetBuilt`: the incidents and their cursor.

## Running it

Node 22 or 24, and yarn 1: `yarn install --frozen-lockfile`. Every setting is read from the environment; none has
a value in this repository (`.env.example` lists them).

| setting | what it is |
|---|---|
| `DATABASE_URL` | The courier's own Postgres. Heroku sets it when the add-on is attached. |
| `POLYGON_RPC_URL` | The node. https, or plain http to this machine only, where the tests run a local chain. |
| `SIGNPOST_ADDRESS`, `BETTING_ENTRY_ID` | Where the set is: the signpost, and the betting entry's number on it. Every address of the set is read from the entry at start, and none is written in this repository. |
| `COURIER_ADDRESS` | The courier's key's address: an address, never a key. Required: the courier does not start without it. A bet's check judges the relay's sender against it, and the node's check makes its calls from it. |
| `COURIER_KEYSTORE_JSON`, `COURIER_KEYSTORE_PASSWORD` | The key: an encrypted keystore, as `cast wallet new` writes one (Web3 Secret Storage v3, scrypt and AES-128-CTR), and its password. Required. The keystore's address must be `COURIER_ADDRESS`, or the start is refused, naming the settings and no value. At start the keystore is opened, the key kept only inside the signer, and both settings leave the process's environment. |
| `COURIER_LOW_POL` | Under this many POL the key's wallet is reported low. 3 unless set. |
| `DOOR_ACCOUNTS` | The accounts the door takes new orders from: the word `any`, or 1 to 64 addresses separated by commas. Required: the courier does not start without it. Read once at start, so a change to it takes a restart. The door alone reads it: an order already taken in stands, and stops and reads are open to every account. |
| `TRACE_CHECK_TRANSACTION` | Optional: a transaction of the chain that reverted with a named error, which the node's check traces to show the node gives a reverted Cross's reason. |
| `PORT` | Where the process listens. 0 is any free port, which is how the tests start it. |
| `DATABASE_CA_FILE` | Optional: a file holding the certificate authority the database is verified against, in place of the pinned `db/database-ca.pem`. It can name another authority and nothing else; verification is never off. |
| `PUBLISHED_REPORTERS_FILE` | Optional: a file holding the published list of reporters, in place of the repository's `published-reporters.json`; the tests name the rig's reporter. It can name another list and nothing else; the game rule is never off. |

- **`yarn start`** is the web process. At start it reads the settings, the database and its schema, the chain and
  the set from the signpost, proves what the node can do, writes this run's row, and listens. Each refusal to start
  is one plain line that names the setting and never prints a value.
- **`yarn db:apply`** applies `db/schema.sql` to `DATABASE_URL`: the release step on every deploy (`Procfile`).
  Every statement in it is safe to run again. It connects through the same function the web process does, so the
  two verify the same authority.
- **`yarn check:node`** makes each request a bet's check will make three ways against `POLYGON_RPC_URL`: at the
  latest block's hash, at the hash of a block 50 back, and at a hash no block has, which must be refused. It also
  reads the relay's storage slot 0 and holds it to the relay's sender; overrides that slot and reads the sender
  back; and runs a call whose answer depends on the block's time at two hashes of two times, so a node that ran a
  call at the wrong block's time is caught. For the sender it reads the latest block's base fee and the tip the node
  suggests, and traces `TRACE_CHECK_TRANSACTION` where it is set; a node that cannot trace is not refused, and a
  reverted Cross's reason then reads "unavailable". Its calls are made from `COURIER_ADDRESS`, or, where that is not
  set, from the relay's sender, and it records which. It prints the verdicts, writes them to `runs/`, and exits 1 when
  the node fails a request the check needs. The web process runs the same check at every start and serves the
  verdicts on the status address; while its node fails one, the door takes no order (`NODE_UNUSABLE`), and the courier checks again by itself: 15 seconds after a failed check, then 30, doubling to every 10 minutes, until one complete required check passes. No restart is needed. `GET /v1/status` shows the recheck's progress in `node.recheck`; `node.usable` is true once a check has passed.
- **`yarn operator`** is the operator's command, run by hand. `yarn operator shut --copy-time <time>`, after every
  old courier process is stopped and before any courier starts on a database restored from an older copy, records
  the restore and shuts every lane by its line: no lane, old or new, reserves, signs or hands off on that database
  again, and nothing in this build lifts that. `yarn operator clear --lane <address> --found "<what was found>"`
  opens a lane shut because its key's nonce was used by a transaction the records do not hold, only when every
  nonce below the key's count at a compatible final block is explained; it refuses a lane shut at a restore.
- **`yarn typecheck`**, **`yarn build:contracts`** (the set the tests deploy, from the pinned contracts) and
  **`yarn test`** (below).

## The start-up, and what it refuses

The courier is told the signpost and the betting entry's number, and takes the set from the entry: the core, the
six modules through the core's registry, the relay as the one listed contract that is neither, and the coin. It
refuses to start unless the entry is a betting entry that is not retired; each listed address holds code that
hashes as the entry says, now and not only when the entry was written; the core is finalized and names the entry's
coin; the relay passes to the set's matching contract and answers the matching contract's own timelock. It then
proves what its node can do, writes its run, takes the lane of its key, and listens. The take raises the lane's
epoch, so a process started earlier stops taking bets; a bet that process held goes back to waiting, and one a
stop came for while held is closed `STOPPED`. The take waits behind any door still holding its share of the lane,
so a bet the earlier process admitted is checked by one of the two.

## The door: `POST /v1/orders`

```
{ "role": "rest" | "take",
  "order": { "account", "gameId", "scorer", "lineTicks", "positionType",
             "oddsTick", "riskAmount", "nonce", "expiry", "minFill" },
  "signature": "0x… (65 bytes)" }
```

The ten fields are the contract's `OspexOrder`, signed under its EIP-712 domain (name `Ospex`, version `3`, the
chain, the matching contract); the amounts are decimal strings in the coin's smallest unit. The signature is the
account's, or, for an order whose nonce names a grant, that grant's agent's (the nonce holds three numbers: the
account's version in its top 128 bits, the grant number in the next 32, 0 for an order the account signs itself,
and the order number in the low 96); and it is in the form the contract takes, its last byte 27 or 28 and its `s`
in the lower half of the curve's order. `role` is not signed:
`rest` keeps the order on the book until its expiry, its cancel or its stop, and the courier never uses it to take;
`take` is a bet, to be filled against the book in one Cross and kept no further. An order hash has one role at this
courier, the first one posted.

The checks, in order; the first that fails is the answer. Before admission (no row, no line; counted by code
on the status address): the body's shape and its size (8 KB), the caller's minute, the node's gate
(`503 NODE_UNUSABLE` while no complete required check of the node has passed in this process; the courier checks it again by itself), the order's own rules as the
contract has them (`PRICE_OUT_OF_RANGE`, `STAKE_NOT_IN_LOTS`, `MIN_FILL_ABOVE_STAKE`, `UNKNOWN_MARKET_CONTRACT`,
`INVALID_LINE`), the signature (`BAD_SIGNATURE`: not in the form the contract takes, or, for an order the account
signs itself, not the account's), the hash on record (a repeat is answered from the record, the
first answer whole, with no chain read; the other role is `ROLE_CONFLICT`), the operator's list of accounts, for
whoever signed the order (`ACCOUNT_NOT_LISTED`, with no chain read), one read of the chain at the latest block named by its hash
(`CHAIN_UNREACHABLE`), for an order under a grant the grant itself, judged whole from that read as the contract
judges it (the signer is the agent of the grant the nonce names, else `BAD_SIGNATURE`; the stake is within the
grant's cap, else `AGENT_STAKE_ABOVE_CAP`; the line is on the grant's list or the list is empty, else
`LINE_NOT_IN_GRANT`; the grant is the account's current one and does not end at or before the chain's time plus
one, else `GRANT_GONE`), the account's registration of the relay (`NOT_REGISTERED`), and the two budgets
(`RATE_LIMIT_EXCEEDED`, naming which). So an order that names a grant it has no right to, a stranger's or a former
agent's, takes nothing from the account's budget and leaves no line. From then on the request is admitted, and
whatever becomes of it is a line:
the contract's own `getOrderHash` must equal the hash computed here (else `INTERNAL_ERROR`, recorded as the
courier's own fault); a stop on record for the hash, which a stop recorded ahead of the order is (`STOPPED`); the
game, whose start must be written, whose reporters must
be exactly the published list, which must not have ended and whose close must be above the chain's time plus one,
for a quote and a bet alike, since the contract refuses a fill from the second of the close (`UNKNOWN_GAME`,
`NO_WRITTEN_START`, `REPORTERS_NOT_THE_PUBLISHED_LIST`, `GAME_ENDED`, `BETS_CLOSED`); the order's standing on chain
(`CANCELLED`: cancelled, at a version the account has left, or under its floor at its version; an order signed for
a version the account is not yet at is refused the same way, and can be posted once the account is there;
`EXPIRED`; `FILLED`), the expiry exact with no margin; for a quote, fewer than 16 live quotes of the
account on that side of that market (`TOO_MANY_QUOTES`): one page of the account's unexpired quotes the courier has
not marked ended, at most seventeen rows; sixteen or more standing, the chain is asked once about sixteen of them,
the ones it shows cancelled, at a version the account has left, under its floor at its version, or under a grant
that is gone are marked `cancelled` in the records at the block read,
and the count is read once more, so one post is one page and at most one read of the chain for the quotes whatever
the account has posted before (each read of the chain is tried once more when it fails, so a post makes at most six
requests to the node: the header, its own read and the quotes' read, twice each; a game's page at most four, its two
headers; a market's page at most eight, its two headers, the quotes' read and, where the market is drawn, the
positions' read); for a bet, the signed stake not above the cap until the lift, both read from the matching contract at the
block (`ABOVE_CAP`), the expiry at most 30 seconds past the chain's time (`EXPIRY_TOO_FAR`), fewer than two of
the account's bets, and 32 in all, waiting their turn (`QUEUE_FULL`), and this process owning the lane and taking
bets (`503 NOT_TAKING_BETS`, read under a share lock that a starting process waits behind). Checks 5 and 8 to 17 run
in one database transaction under the order's hash lock. A quote accepted is `201 resting`; a bet accepted is `202
queued`, recorded and waiting its turn, and the lane is woken. Either answer is the order's record, which carries the
chain's time it was taken at as `chainTime`; a repeat post is answered with the same record, a judged bet's with its
verdict or its Cross.

The two budgets are rows in the database, one count for every process and across a restart: an account's 240
admitted requests at once and 12 a minute after; the courier's 2,400 at once and 60 a minute after, for all
accounts together. Their clock is the chain's time, read at the block the door named. A request over a budget is
not admitted, and the row counts how many and when last.

`GET /v1/orders/{hash}` is the courier's record of one order. Its `state` is `resting` for a quote the courier has
not marked ended, else how the order ended here: `stopped`, `expired`, `filled`, or `cancelled`, with `endedAt` and,
for `cancelled`, `endedBlock`, the block the chain was read at. A bet's is `queued` while it waits (`turn: waiting`),
is being checked (`turn: checking`) or is being signed and handed to the chain (`turn: sending`); then `refused` or
`lapsed` with its verdict, `stopped`, or its Cross's state with the Cross: `unknown`, `sent`, `pending`, `confirmed`,
`reverted`, `expired unmined`, `replaced` or `not sent` (`docs/API.md`, part 3a). An order that ended twice keeps the first end. For a hash stopped ahead of its order, which holds no order here, the
answer is `state: "stopped ahead"` with `stoppedAt` and no field of the order: the signed original a stop ahead
was recorded with is served on no route.

**The mark of a quote the chain shows ended.** Every request that asks the chain about a quote the courier holds (the
door's count above; the market's page, below) and is shown it ended marks it in the records in that same request,
at the block it read, and a marked quote is asked about no more: `cancelled` where the chain shows it cancelled, at
a version the account has left, under its floor at its version, or under a grant that is gone (not the account's
current grant, or ending at or before the block's time plus one), the account's own acts or its grant's own end;
`filled` where it shows less than a lot of its stake
left, a fill through another courier the account registered (this courier's own fills are marked `filled` too, at
their final block). A quote partly filled with a lot or more left stands, counted and listed with
what remains. The mark is at the block read and not at finality, so it is read again once the final block reaches that
height: where the block is on the final block's chain the mark stands, final; where it is not, the order is read at
the final block, and the mark is written again there or lifted, and a quote with a stop on record is set stopped. One thing
a read can show is not marked: an account that has dropped the relay, which is not an end of the quote and is undone
by the account itself, so its quotes are not listed while it stands unregistered and are listed again after. The
expiry mark is unchanged: against the final block's time, in the book's reads. The plan's fill marks were this
courier's own final Crosses; the fill seen through another courier, marked at the block read, is an amendment to it,
said as one.

## What is served

JSON, under `/v1`, over https only (behind Heroku's router; plain http is served only from this machine). No sign-in
and no secret: the book is public. Every refusal is `{error, code}`, a plain sentence and an UPPER_SNAKE code.
Requests from one network address are limited to 600 a minute, counted in memory; the courier keeps no log of
addresses, and an address whose minute has passed leaves the count on a clock, whether or not it is seen again, so
what is held is a minute's addresses and no more; the status address says how many stand (`addressMinute`), never
which. The stop route has a count of its own, 600 stop requests a minute an address (`stopsMinute`), which no other
request from the address counts against and which counts against no other route: a maker's posting and reading do
not hold up its stop. The address is the last value of `X-Forwarded-For`, the one the router appended, so the courier runs behind
one router that appends the caller's address, Heroku's, and is reachable no other way: anywhere else the last
forwarded value is the caller's own choice, and with it the count. The server waits ten seconds for a request to
arrive whole, headers and body (`timeouts` on the status address), then answers 408 and closes the connection: an
order's body is at most 8 KB and a read has none, so a request still arriving after ten seconds is not one the
courier waits on; Node's own default is five minutes.

- `GET /healthz`: the process answers, and no more. `GET /readyz`: the database answers.
- `GET /v1/status`: what stands now. This run; the open conditions; the number of the newest report line; the last
  block the courier read, and when (a quiet courier reads no chain, so an old one means a quiet courier and nothing
  more); the set, every address, as read from the signpost at start, and the block it was read at; the relay's
  sender, the key's address (`COURIER_ADDRESS`), and the lane: the run that owns it, its epoch, and whether this
  process takes bets; every lane's open Cross, its state and, once recorded, its transaction and nonce, and no bet
  hash; and each lane shut, with the line
  that shut it, a restore's hold among them; what the node can do, its trace included; the published bounds, and the
  chain's limits (the most gas one transaction may carry); the settings;
  this run's counts of requests refused before admission, by code; the database's size; and what is not yet built.
  If the database cannot be read it answers `503` and says that: it does not serve what it last knew as if it were
  now. A condition listed means the last state-changing decision the records made for it was an opening; one not
  listed means that decision was a clearing, or there has been no opening. Neither is a present-tense assertion
  that the chain is up or down: the records apply outcomes in the order they process them (below), and a `503
  CHAIN_UNREACHABLE` on a read is that read's own failure, not the listing's. The bookkeeping behind the listing is
  awaited by each read but best-effort: a write to the database that fails, or a process that dies between its
  read and its statement, loses that one outcome, and a later read applies its own outcome, with no promised time
  by which the listing catches up. What is on the status address is what the courier wrote down, in the order it
  wrote it down, and no more.
- `POST /v1/orders` and `POST /v1/stops`: the door and the stop. Their bodies, their answers and every code are
  in `docs/API.md`.
- `GET /v1/runs?after=&limit=`: the runs, 100 to a page: each start of the process, and each stop the process
  wrote itself. A process that dies writes nothing, and no later start writes it for it. This is the courier's own
  account of when it was running, not a measure of whether a caller could reach it.
- `GET /v1/book?gameId=[&after=scorer:lineTicks&limit=]`: the markets of a game that hold a live quote, 100 to a
  page in the order of the market contract's address and then the line, each side's count within the bound of
  2,000 rows and whether the bound ended the count, at one block named by number, hash and time, with the final
  block beside it; `more` says whether markets follow and `next` names the last market of the page, which the
  next request passes as `after`. A page's work is the page's: the game's (market, side) pairs are walked along an
  index on the game from the cursor, one probe a pair, at most two for each market of the page plus one, and only
  the page's markets are scanned; what the book holds on other games enters nowhere. `GET /v1/book?gameId=&scorer=&lineTicks=[&side=A|B&after=tick:record&limit=]`: one market's
  quotes, 50 a side to a page at most, in the fill-priority order; each with `remaining` (the signed stake less
  what the chain shows filled) and `payable` (what the account's balance and allowance cover, this quote alone);
  once per account on the page, its balance and allowance; a page short of its limit says whether the book or the
  bound ended it, and where the next page starts. Listed: quotes not stopped, not expired at the block, not
  cancelled, not at a version the account has left, not under its floor at its version and not under a grant that
  is gone, with a lot or more left, whose account still has the relay registered. A request that
  is returned an expired quote marks it, where the final block's time plus one has reached its expiry, so the next
  request does not meet it; a backlog the final block has not passed is met again, and the answer names the bound
  and never an empty book. A quote the chain shows ended is marked by the page that read it, at the block read (the
  mark, above), and is returned to no later request: `cancelled` or `filled`, counted on the page as
  `markedCancelled` and `markedFilled`. The game's list asks the chain nothing: its counts are the courier's records as
  they stand, right once any request has asked the chain about the quotes, and the market's page is the one checked
  against the chain.

Two standing conditions are raised in this build. `cross-unreconciled` opens where a nonce of the courier's key is
used at a final block by a transaction its records do not explain; it shuts that key's lane until the operator clears
it with every nonce explained, or a rotation read at a final block retires the key. `chain-unreachable` opens when
the records process a read of
the chain that failed and failed again on its one retry, including a required header or state value that cannot be
decoded or a refusal to read the named block; it clears when the records next process a usable read that succeeded
while it is open, whichever process made the read. An intelligible negative answer from a contract (a game the set
does not know, where the call allowed failure) is a successful read, not the chain unreachable; a fault of the
courier's own is no failure of the node's and opens nothing. Outcomes are applied in the records' processing order,
not in the order the chain was observed: a success recorded late may clear a failure observed after it, and a
failure recorded late may open after a success observed after it. No outcome is discarded because its age, its wait
on the process or its trip to the database exceeded a time; no time decides a transition. Each opening and clearing
is a numbered line in the records, written in one transaction with the condition's row, and every write of the
condition is one writer form: the key's lock, the open row locked, the deciding fact read again on fresh state after
the lock, the line and the row together; the lookup a read makes before it decides only that nothing need be
written. Four cases and no others: closed and a success, nothing; closed and a failure, one opening and its line;
open and a success, one clearing and its line; open and a failure, nothing. Each read applies its own outcome before
it returns, so no outcome is lent to a later request, no path out of a request has anything to settle, and no
process holds a belief about the condition. The bookkeeping is awaited but best-effort: a write to the database that
fails is a log line and the outcome is lost with it, a process that dies between its read and its statement loses
that outcome too, and a later read applies its own outcome, with no promised time by which the records catch up; so
the records hold what the courier wrote down, and an outage or a recovery whose write was lost is not in them. That
is a loss, not a discard: no outcome is discarded for its age. A result the node marks failed where the call allowed
no failure (one of the three block probes, or a state value the read requires) is an answer the read cannot use,
whatever its bytes decode to, and is tried once more like any failure; the games set's negatives, where the call
allowed failure, keep their flag and their meaning. The request holds no connection of the reads' pool at any of its
reads, so the condition's statements never wait on a connection the request holds. The times on the rows and the
lines are the writing transaction's, diagnostics: neither is proof of the order the chain was observed in.

## The database

The courier's own Postgres, `db/schema.sql`: eleven tables (orders, stop_messages, stops, lanes, crosses, legs,
events, conditions, accounts, runs, games) and the indexes the book, the door and the stop read along. A bet's
check writes `lanes` (which run owns the lane, its epoch, the bet it holds) and, for a bet found ready, `crosses`
and `legs`: the Cross it sends, from its intent to what became of it on the chain, and what the check found. The process holds
three pools on it: four
connections for the reads and the records, one for the lane's steps, and one for the door, on which a post's admission transaction (the
budgets' rows locked, through the record's commit, a read of the chain inside it) runs one post at a time in the
process; the posts waiting hold nothing, so a reader and another account are answered while a burst of posts runs,
and the courier's row serializes the posts across processes anyway. A stop that is under the budgets runs on the
door's connection too, as a post does; a stop of carried orders, free of them, runs on the reads' pool and locks no
budget row; and a stop reads the chain before its transaction, not inside it. The three statements that write how an
order ended (the stop's mark, the page's mark of an expired quote, and the mark of a quote the chain shows ended)
each take the locks of the rows they go to write in the order of the orders' hashes before writing any, so no two of
those statements take the same two rows in opposite orders. A request that waits ten seconds for a
connection of either pool and gets none is answered `503 DATABASE_UNREADABLE` with a retry time of one second. The schema's comments say what each bound
counts: a scan along the book's index is bounded by the rows it is returned, which is what `LIMIT` counts, and not
by the index entries it visits, the rows it fetches or the pages it reads to return them. That work is measured
(`docs/COST.md`, `tests/cost.test.ts`), and the orders table's maintenance is chosen with the measurement in view:
due for vacuum at 2,000 dead versions whatever its size (a chosen batch, the bound of rows one request is returned,
not a measured optimum or a ceiling), with its indexes cleaned at every vacuum. The status address
serves the settings as the database holds them, under `database.maintenance`, and the bytes a row takes with its
indexes under `database.tables` and `database.growth`.

The database's certificate is checked against `db/database-ca.pem`: Amazon's global bundle for its database service, from https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem, sha256 `90a6f1a7978a1b1b096dca6c57511ca48d3b8cf052f8e704baf358f34ea2f21b`. To check the file: `sha256sum db/database-ca.pem`. The certificate must also name the database's host, by name or by address. A database on this machine is reached without TLS unless `DATABASE_CA_FILE` names a file. A file that holds no certificate is refused. An option in `DATABASE_URL` cannot turn verification off: only the URL's user, password, host, port and database are read.

## The published list

`published-reporters.json` is the list of reporters a game must have, exactly, for the courier to carry it. It is a
file in this repository, changed by a reviewed commit, and is never read from the chain's approved list. The door
compares a game's reporters with it at every order; the status address serves the list under `published`.

## The tests

`yarn test` needs: `TEST_DATABASE_URL`, a Postgres server on this machine (the tests create and drop their own
databases there; the cost test lays 500,000 rows and needs the `pgstattuple` extension, which the server's contrib
modules provide); `anvil` and `forge` on the PATH, with the contracts built once by `yarn build:contracts`; and
`openssl` on the PATH, for the TLS test's authorities. CI (`.github/workflows/ci.yml`) provides all three.

The orders, the stops, the book, the budgets and a bet's check are tested from a user's side: orders and stop
messages signed with real keys, posted over HTTP to the courier running as its own process, and judged by the
answer, the rows and the lines. A bet's check is `tests/precheck.test.ts`; the lane, its take, its reservation and
what a lost database or a stop does to it, `tests/lane.test.ts`; and `tests/differential.test.ts` holds the
courier's record of a Cross against what the contract does with the same orders in the next block, from the same
state. The sender's cases run on a chain that mines a block every two seconds with its pool open, and whose final
block the proxy names: the gate and the stops around it (`tests/sender.test.ts`); send once across the process's
lives, killed at each step (`tests/sendonce.test.ts`); a restore and the operator's command
(`tests/restore.test.ts`); a rotation and the key's hold (`tests/rotation.test.ts`); the marks read again at the
final block (`tests/marks.test.ts`); and the outcome and a revert's reason (`tests/outcome.test.ts`). Signatures are
counted at the signer and hand-offs at the proxy, across every life of the process. Where a case must hold the lane at a known step, the courier is started through the tests' own start file
(`tests/support/hooked-server.ts`), the production start with a test's hold points passed in; the production start
file has none. The stop's cases are `tests/stops.test.ts`, numbered as its plan numbers them; several start a
second courier process on the same chain and database, and the ones that need two requests in a known order hold
a lock of the test's own in the database, or one request at the proxy, and watch the other arrive. The rig's final block
is named by the test through the proxy where a test needs it: anvil's own answer for the `finalized` tag is the
block 64 behind the head.

The rig is a local chain with the set deployed from the pinned contracts, from their build artifacts: a six-decimal
coin; a stock timelock with a test key as its proposer and a 60-second delay; the games set with a fixture reporter
as its first-n reporter, and one game with its start written; the betting set, bootstrapped and finalized; the
relay; a signpost whose first entry is the games set and whose betting entry is added through the timelock, as a
set is listed live; two accounts with coin, an allowance to the positions contract and the relay registered. The
courier is then started as its own process against that chain and a real Postgres, and the tests speak to it over
HTTP. Between the courier and the chain sits a proxy the tests control: it counts requests, can refuse or rewrite
one, and answers the `finalized` tag itself.

What the rig proves is the process, the start-up, the schema and the reads. What the app's own node accepts is
proved only against that node: `yarn check:node`, run once against it with its output kept, and then at every
start.

## Layout

```
Procfile                 release: apply db/schema.sql.  web: one process.
db/schema.sql            the one schema file
published-reporters.json the published list, changed by a reviewed commit
courier/
  server.ts  config.ts  startup.ts
  http/      service.ts  routes.ts  limits.ts
  chain/     abi.ts  set.ts  snapshot.ts  rpc.ts  node.ts  reads.ts
  orders/    order.ts  door.ts  standing.ts  budgets.ts  published.ts  stop.ts  stops.ts  wire.ts
  check/     lane.ts  precheck.ts  walk.ts  pull.ts  decode.ts  sentences.ts  hooks.ts
  send/      signer.ts  checks.ts  chain.ts  outcome.ts  settle.ts  reason.ts  marks.ts  recovery.ts  operator.ts
  records/   store.ts  orders.ts  stops.ts  lanes.ts  crosses.ts  events.ts  runs.ts  conditions.ts
  status/    status.ts
  book/      read.ts
scripts/     apply-schema.ts  check-node.ts  operator.ts
docs/        API.md  INCIDENT_NOTES.md  FILL_PRIORITY.md  COST.md
tests/       the suite, its support (the rig, the proxy, the TLS front, the tests' start file) and fixtures
contracts/   a submodule: the contracts repository at the pinned commit, for the tests only
```

The contracts submodule is pinned to one commit. Each time it moves, it moves in a change of its own, and the ABI
test (`tests/abi.test.ts`) says what the interface changed.

MIT.
