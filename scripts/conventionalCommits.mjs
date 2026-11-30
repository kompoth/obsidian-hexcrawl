export const COMMIT_TYPES = [
	"feat",
	"fix",
	"perf",
	"revert",
	"refactor",
	"docs",
	"style",
	"test",
	"build",
	"ci",
	"chore",
];

export const COMMIT_RE = new RegExp(
	`^(?<type>${COMMIT_TYPES.join("|")})(\\((?<scope>[^)]+)\\))?(?<breaking>!)?: (?<description>.+)$`,
);
