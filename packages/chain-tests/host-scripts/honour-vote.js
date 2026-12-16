// A product script for `truapi-host signing-host --script`, which provides `truapi`. Casts each
// vote in HONOUR_VOTES on a tag subject and prints one `{"honourVote": …}` line per vote once
// its status is final.

const votes = JSON.parse(process.env.HONOUR_VOTES ?? "[]");
const FINAL = ["None", "Done", "Failed"];

for (const { tag, direction } of votes) {
  const subject = { tag: "Tag", value: tag };
  const voteResult = await truapi.honour.vote({ subject, direction });
  if (voteResult.isErr()) {
    report({ tag, error: voteResult.error });
    continue;
  }
  const final = await new Promise((resolve, reject) => {
    truapi.honour.statusSubscribe({ request: { subject } }).subscribe({
      next: (status) => FINAL.includes(status.tag) && resolve(status),
      error: reject,
    });
  });
  report({ tag, final });
}

function report(outcome) {
  console.log(JSON.stringify({ honourVote: outcome }, (_, value) => (typeof value === "bigint" ? value.toString() : value)));
}
