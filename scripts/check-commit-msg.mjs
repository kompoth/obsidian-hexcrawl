import { readFileSync } from "fs";
import { COMMIT_RE } from "./conventionalCommits.mjs";

// Matches the bare "x.y.z" commit `npm version` creates (see version-bump.mjs) and the
// merge commits git itself writes — neither goes through a human committer.
const EXEMPT_RE = /^(\d+\.\d+\.\d+|Merge )/;

const msgPath = process.argv[2];
if (!msgPath) {
	console.error("Usage: node check-commit-msg.mjs <commit-msg-file>");
	process.exit(1);
}

const subject = readFileSync(msgPath, "utf8").split("\n")[0].trim();

if (COMMIT_RE.test(subject) || EXEMPT_RE.test(subject)) {
	process.exit(0);
}

console.error(
	`Commit message must follow Conventional Commits (https://www.conventionalcommits.org), e.g. "fix: handle empty input".\nGot: "${subject}"`,
);
process.exit(1);
