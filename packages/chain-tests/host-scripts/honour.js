// A product script for `truapi-host signing-host --script`, which provides `truapi`. Sends each
// request in HONOUR_REQUESTS on a tag subject, a vote or a clear as its `action` says, and prints
// one `{"honourRequest": …}` line per request once its status shows a block or an end.

const requests = JSON.parse(process.env.HONOUR_REQUESTS ?? "[]");
// Not `Done` alone: truapi-host stops following a transaction 30 s after its last status, so a
// slower finality leaves it `InBlock` for good (https://github.com/paritytech/truapi/issues/2556).
// The test reads finality from its own client.
const REPORTED = ["None", "InBlock", "Done", "Failed"];

for (const { tag, action } of requests) {
  const subject = { tag: "Tag", value: tag };
  const result =
    action.tag === "Clear"
      ? await truapi.honour.clear({ subject })
      : await truapi.honour.vote({ subject, direction: action.value });
  if (result.isErr()) {
    report({ tag, error: result.error });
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
  console.log(JSON.stringify({ honourRequest: outcome }, (_, value) => (typeof value === "bigint" ? value.toString() : value)));
}
