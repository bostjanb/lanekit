export class UsageError extends Error {
  code = 1;
}

export class Refused extends Error {
  code = 2;
}
