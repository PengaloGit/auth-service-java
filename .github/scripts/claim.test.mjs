import { test } from "node:test";
import assert from "node:assert/strict";
import { isClaim, decide } from "./claim.mjs";

const claims = [
  "/claim",
  "Hi @tirth6851 can I take this ? ",
  "Hi, I'd like to work on this. I reviewed `src/main/resources` and will open a PR.",
  "Hi! I\u2019d like to work on this issue. Is this issue available?",
  "Hi, I'd like to take this one, please. Here's my plan:",
  "I'd like to take this one, starting with the ADR.",
  "Hi @tirth6851, I'd like to work on issue #27. I'll configure the pool.",
  "Thanks for the pointers. I'm taking this one.",
  "Could you assign this to me?",
  "please assign me",
  "Can I pick this up?",
];

const notClaims = [
  "Is this still available?",
  "I won't be able to take up this issue for now. Please unassign me.",
  "I can't work on this.",
  "Don't assign me yet, I have a question.",
  "> can I take this?\n\nThat was asked above.",
  "```\ncan I take this\n```",
  "I will take this approach in another project.",
  "Can I take a look at the logs first?",
  "I'd like to work on #99.",
  "If you want to pick up another issue, feel free.",
];

for (const body of claims) {
  test(`claim: ${body}`, () => assert.equal(isClaim(body, 27), true));
}
for (const body of notClaims) {
  test(`not a claim: ${body}`, () => assert.equal(isClaim(body, 27), false));
}

const comment = (over = {}) => ({
  body: "can I take this?",
  user: { login: "newcomer", type: "User" },
  author_association: "NONE",
  ...over,
});
const issue = (over = {}) => ({
  number: 27,
  state: "open",
  labels: [{ name: "help wanted" }],
  assignees: [],
  ...over,
});

test("assigns a free, labelled issue", () => {
  assert.equal(decide(comment(), issue(), []), "assign");
});
test("the issue itself does not count against the one-issue limit", () => {
  assert.equal(decide(comment(), issue(), [{ number: 27 }]), "assign");
});
test("one open issue per person", () => {
  assert.equal(decide(comment(), issue(), [{ number: 5 }]), "busy");
});
test("an issue held by someone else is taken", () => {
  assert.equal(decide(comment(), issue({ assignees: [{ login: "other" }] }), []), "taken");
});

const silent = {
  "the assignee commenting again": [comment(), issue({ assignees: [{ login: "newcomer" }] })],
  "a closed issue": [comment(), issue({ state: "closed" })],
  "a pull request": [comment(), issue({ pull_request: {} })],
  "an issue not offered to contributors": [comment(), issue({ labels: [{ name: "bug" }] })],
  "a bot": [comment({ user: { login: "x[bot]", type: "Bot" } }), issue()],
  "the owner": [comment({ author_association: "OWNER" }), issue()],
  "an ordinary question": [comment({ body: "How do I run this?" }), issue()],
};
for (const [name, [c, i]] of Object.entries(silent)) {
  test(`ignores ${name}`, () => assert.equal(decide(c, i, []), null));
}
