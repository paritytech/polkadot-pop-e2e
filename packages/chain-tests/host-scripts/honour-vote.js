// A product script for `truapi-host signing-host --script`, which provides `truapi`. Casts each
// vote in HONOUR_VOTES on a tag subject and prints one `{"honourVote": …}` line per vote once
// its status shows a block or an end.

const votes = JSON.parse(process.env.HONOUR_VOTES ?? "[]");
// Not `Done` alone: truapi-host stops following a transaction 30 s after its last status, so a
// slower finality leaves it `InBlock` for good (https://github.com/paritytech/truapi/issues/2556).
// The test reads finality from its own client.
const REPORTED = ["None", "InBlock", "Done", "Failed"];

for (const { tag, direction } of votes) {
  const subject = { tag: "Tag", value: tag };
  const voteResult = await truapi.honour.vote({ subject, direction });
  if (voteResult.isErr()) {
    report({ tag, error: voteResult.error });
    continue;
  }
  const status = await new Promise((resolve, reject) => {
    truapi.honour.statusSubscribe({ request: { subject } }).subscribe({
      next: (update) => REPORTED.includes(update.tag) && resolve(update),
      error: reject,
    });
  });
  report({ tag, status });
}

function report(outcome) {
  console.log(JSON.stringify({ honourVote: outcome }, (_, value) => (typeof value === "bigint" ? value.toString() : value)));
}
