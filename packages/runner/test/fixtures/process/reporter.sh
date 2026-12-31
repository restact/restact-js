#!/bin/sh
# The child of the limit shell's B1 tests: prints its state to stderr, one "reporter key=value" line each, and exits 0.
# It allocates nothing and starts one short-lived utility (od) at a time, for the byte counts.
# The limits come first: under a task limit the od runs below can fail to fork on a busy machine, and that must not
# hide the rows a test reads.
limited=0
printf 'reporter cwd=' >&2
pwd -P >&2
for arg in "$@"; do
  printf 'reporter arg=%s\n' "$arg" >&2
done
while IFS= read -r row; do
  case $row in
    "Max processes"*)
      printf 'reporter limit=%s\n' "$row" >&2
      # shellcheck disable=SC2086 # the word split picks the columns: Max processes <soft> <hard> processes
      set -- $row
      # A soft limit under 1000 is the limit shell's: the host's own default is higher.
      case $3 in
        unlimited) ;;
        *) [ "${#3}" -le 3 ] && limited=1 ;;
      esac
      ;;
    "Max data size"* | "Max cpu time"* | "Max file size"* | "Max core file size"* | "Max stack size"*)
      printf 'reporter limit=%s\n' "$row" >&2
      ;;
    *) ;;
  esac
done </proc/$$/limits
read -r oom </proc/$$/oom_score_adj
printf 'reporter oom_score_adj=%s\n' "$oom" >&2
for entry in /proc/"$$"/fd/*; do
  printf 'reporter fd=%s\n' "${entry##*/}" >&2
done
# Under a task limit of the shell's a fork can fail or retry for a long time (bash sleeps and retries), and the user's other processes
# count against the limit; the byte counts need a fork, so they are left out and the test reads the limit rows.
if [ "$limited" = 1 ]; then
  printf 'reporter environ_bytes=skipped\nreporter stdin_bytes=skipped\n' >&2
  exit 0
fi
# wc -c reads 0 for a /proc file, so od prints one token a byte and the token count is the byte count.
# shellcheck disable=SC2046,SC2312 # the word split is the count; od's status adds nothing to it
set -- $(/usr/bin/od -An -v -tu1 </proc/$$/environ)
printf 'reporter environ_bytes=%s\n' "$#" >&2
# shellcheck disable=SC2046,SC2312 # the word split is the count; od's status adds nothing to it
set -- $(/usr/bin/od -An -v -tu1)
printf 'reporter stdin_bytes=%s\n' "$#" >&2
exit 0
