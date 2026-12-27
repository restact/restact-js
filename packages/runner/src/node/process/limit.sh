# The limit shell of the process executor (ADR 0024 section 2). The host runs it as
#   <launcher prefix> /bin/sh -c <this text> restact-limit 1 <mode> <data> <tasks> <host pid> <host pid namespace>
#     <helper pid> <slot id> <node> <root> <n> <file 1> ... <file n> [targets <dir 1> ... <dir m>] -- <child argv>
# and the child is Node, started through /usr/bin/env -i. The shell tests the reach of the process it runs as (rules 1 to
# 4 and ruling 18), sets the limits the child cannot raise, and replaces itself with the child.
# It reads no input, writes nothing to descriptor 1 (the channel) and reads no byte of descriptor 0. It never expands
# an operand as code: each is a quoted variable or a positional parameter. Its lines go to stderr:
#   restact-limit/1 refuse <id> [<key>=<token>]... [path=<rest of the line>]
#   restact-limit/1 usage <reason>
#   restact-limit/1 end <number of refuse lines>
# Exit status: 2 for a usage line, 3 for a refusal. A wrapper can change it, so the host reads the lines.
# A function exported by a bash parent stands in for a regular builtin or utility of its name (special builtins are
# found first; dash and busybox import no function). unset -f on a name that is not a function succeeds in all three.
unset -f '[' cat cd kill printf read readlink shopt test true ulimit 2>&- || :
# +C: a noclobber inherited through SHELLOPTS would silently skip the oom_score_adj write.
set -f -u +e +x +v +C
NL='
'
PATH=/usr/bin:/bin
# bash takes options from BASHOPTS and a function depth from FUNCNEST. nocasematch would list one of two directories whose
# names differ in case only, failglob would skip a loop when one of its patterns matches nothing, and a low FUNCNEST
# makes bash 5.2 skip the whole reach test and go on. Other shells have no shopt.
# shellcheck disable=SC3044
shopt -u failglob nocasematch 2>&- || :
unset FUNCNEST
TAB=$(printf '\t')
IFS=" $TAB$NL"

nref=0

# refuse <id> [key=value]...
refuse() {
  nref=$((nref + 1))
  printf 'restact-limit/1 refuse %s' "$1" >&2
  shift
  for r_kv in "$@"; do
    printf ' %s' "$r_kv" >&2
  done
  printf '\n' >&2
}

# refusep <id> <path> [key=value]...: the path goes last, cut at a newline so that a name cannot forge a line.
refusep() {
  rp_id=$1
  rp_path=${2%%"$NL"*}
  shift 2
  refuse "$rp_id" "$@" "path=$rp_path"
}

usage() {
  printf 'restact-limit/1 usage %s\n' "$1" >&2
  exit 2
}

finish() {
  printf 'restact-limit/1 end %s\n' "$nref" >&2
  exit 3
}

# A positive decimal number of at most 12 digits, with no sign and no leading zero.
is_num() {
  case $1 in
    '' | 0* | *[!0-9]*) return 1 ;;
    *) ;;
  esac
  [ "${#1}" -le 12 ]
}

# A slot id: a positive decimal of at most 10 digits, no leading zero, from 1 to 4294967294 (2^32 - 2: -1 is no id).
is_slot_id() {
  is_num "$1" || return 1
  [ "${#1}" -le 10 ] && [ "$1" -le 4294967294 ]
}

# ---- Step 1: the arguments ----
[ "$#" -ge 11 ] || usage too-few-arguments
[ "$1" = 1 ] || usage bad-version
mode=$2
case $mode in
  reach | skip | floor | floor+core-pattern | floor+dev-null-owner | floor+core-pattern+dev-null-owner) ;;
  *) usage bad-mode ;;
esac
data=$3
[ "$data" = unlimited ] || is_num "$data" || usage bad-data
tasks=$4
[ "$tasks" = - ] || is_num "$tasks" || usage bad-tasks
hostpid=$5
is_num "$hostpid" || usage bad-host-pid
hostns=$6
case $hostns in
  "pid:["*"]") ;;
  *) usage bad-namespace ;;
esac
ns_digits=${hostns#"pid:["}
ns_digits=${ns_digits%"]"}
case $ns_digits in
  '' | *[!0-9]*) usage bad-namespace ;;
  *) ;;
esac
helper=$7
[ "$helper" = - ] || is_num "$helper" || usage bad-helper
slot=$8
[ "$slot" = - ] || is_slot_id "$slot" || usage bad-slot-id
node=$9
root=${10}
case $node in
  /*) ;;
  *) usage bad-node ;;
esac
case $root in
  /*) ;;
  *) usage bad-root ;;
esac
nfiles=${11}
case $nfiles in
  0 | [1-9]*) ;;
  *) usage bad-count ;;
esac
case $nfiles in
  *[!0-9]*) usage bad-count ;;
  *) ;;
esac
[ "${#nfiles}" -le 6 ] || usage bad-count
# A path that holds white space or a backslash is the reach test's concern alone: the lists below split on newlines
# and the mount table escapes the others.
if [ "$mode" = reach ]; then
  for pc in "$node" "$root"; do
    case $pc in
      *" "* | *"$TAB"* | *"$NL"* | *\\*) usage bad-path-chars ;;
      */../* | */.. | */./* | */.) usage bad-path-dots ;;
      *) ;;
    esac
  done
  # Zero files would pass every package check with nothing read.
  [ "$nfiles" != 0 ] || usage bad-count
fi
shift 11
[ "$#" -ge "$((nfiles + 2))" ] || usage bad-count
idx=0
filelist=
for f in "$@"; do
  idx=$((idx + 1))
  if [ "$idx" -le "$nfiles" ]; then
    case $f in
      *"$NL"* | */../* | */.. | */./* | */.) usage bad-file ;;
      "$root"/*) ;;
      *) usage bad-file ;;
    esac
    filelist=$filelist$f$NL
  else
    case $f in
      -- | targets) ;;
      *) usage no-separator ;;
    esac
    break
  fi
done
shift "$nfiles"
# The directories the child must not be able to search, kept as the package files are. Only the reach test looks.
targetlist=
if [ "$1" = targets ]; then
  shift
  ntargets=0
  sep=
  bad=
  for tg in "$@"; do
    case $tg in
      --)
        sep=1
        break
        ;;
      *) ;;
    esac
    ntargets=$((ntargets + 1))
    case $tg in
      *"$NL"* | *//* | */ | */../* | */.. | */./* | */.) bad=1 ;;
      /*) ;;
      *) bad=1 ;;
    esac
    targetlist=$targetlist$tg$NL
  done
  [ "$sep" = 1 ] || usage no-separator
  { [ "$mode" = reach ] && [ "$ntargets" != 0 ] && [ "$bad" != 1 ]; } || usage bad-target
  shift "$ntargets"
fi
shift
[ "$#" -ge 1 ] || usage bad-child
# The child's first word is a command name for env: absolute, and not an assignment.
case $1 in
  /*=*) usage bad-child ;;
  /*) ;;
  *) usage bad-child ;;
esac

# ---- Step 2 ----
cd / 2>&- || {
  refuse shell-cd
  finish
}
# A /dev/null that does not open to write ends a non-interactive shell at its first redirection (a special builtin's
# redirection error, POSIX 2.8.1), so it is checked before any other use of it, in every mode, with stderr closed.
# [ -w ] is its own system call: one that a filter blocks would make every later -w test false, so it is a control in
# reach mode; no other mode's test uses -w, and a host whose filter blocks it must still start, so the open alone decides.
# attempt: dev-null-write
# A regular file or link at /dev/null would collect every later step's errors and be read as Node's OpenSSL config, and
# the open would create one where /dev is writable, so it has to be a character device and no link before it is opened.
{ [ -c /dev/null ] && ! [ -L /dev/null ]; } 2>&- || { refusep dev-null-write /dev/null; finish; }
{ true 3>/dev/null && { [ "$mode" != reach ] || [ -w /dev/null ]; }; } 2>&- || { refusep dev-null-write /dev/null; finish; }

# The slot's ids: the preset's setpriv gives the slot id as uid and gid, and a name lookup can map the number to another
# account, so the shell compares all eight ids (real, effective, saved, file-system) before the reach test and the child. A line
# that cannot be read refuses too.
if [ "$slot" != - ]; then
  ids_u=
  ids_g=
  { while read -r ik i1 i2 i3 i4 _; do
    case $ik in
      Uid:) ids_u=$i1,$i2,$i3,$i4 ;;
      Gid:) ids_g=$i1,$i2,$i3,$i4 ;;
      *) ;;
    esac
  done </proc/self/status; } 2>/dev/null
  ids_ok=1
  for ids_v in "$ids_u" "$ids_g"; do
    [ "$ids_v" = "$slot,$slot,$slot,$slot" ] || ids_ok=0
  done
  if [ "$ids_ok" = 0 ]; then
    # A missing line, or a line with a missing field, is unreadable: no partial list is shown.
    case $ids_u in
      '' | , | *,, | ,* | *, | *,,*) ids_u=unreadable ;;
      *) ;;
    esac
    case $ids_g in
      '' | , | *,, | ,* | *, | *,,*) ids_g=unreadable ;;
      *) ;;
    esac
    refuse uid-slot-ids "want=$slot" "uid=$ids_u" "gid=$ids_g"
    finish
  fi
fi

# ---- Step 3: the reach test ----
# Calls <callback> with each newline-ended entry of <list>, in order.
# The split is linear; cutting one entry at a time copies the rest each pass (#608). IFS is a newline for the split
# only, and set -f, on at every call, keeps a name from globbing.
walk() {
  IFS=$NL
  # Unquoted on purpose: the list is split into its entries here.
  for w_p in $1; do
    IFS=" $TAB$NL"
    "$2" "$w_p"
  done
  IFS=" $TAB$NL"
}

# status_of <Key:>: sets sa and sb to the first two fields of that line of /proc/self/status, or to nothing.
status_of() {
  sa=
  sb=
  { while read -r sk sv1 sv2 _; do
    if [ "$sk" = "$1" ]; then
      sa=$sv1
      sb=$sv2
    fi
  done </proc/self/status; } 2>/dev/null
}

# mount_id <path>: sets mnt to the mount ID of a descriptor open on the path, or to nothing. Where /dev/null cannot be
# opened the group's 2>/dev/null fails before the read, so mnt is empty and the caller refuses.
mount_id() {
  mnt=
  { while read -r mi_k mi_v; do
    case $mi_k in
      mnt_id:) mnt=$mi_v ;;
      *) ;;
    esac
  done </proc/self/fdinfo/3; } 2>/dev/null 3<"$1"
}

# mount_scan <mount id>: sets m_found, m_ro (the mount is read-only) and m_rw (a writable mount of the same device is
# listed), from two passes over mountinfo. m_found needs both to meet the mount's own line; a read cut short after that
# line is not detected. atk_owned accepts a mount only when m_found and m_ro are set and m_rw is not; a read-only
# mount's line never sets m_rw.
mount_scan() {
  m_found=0
  m_ro=0
  m_rw=0
  m_dev=
  { while read -r ms_id _ ms_dev _ _ ms_opts _; do
    if [ "$ms_id" = "$1" ]; then
      m_found=1
      m_dev=$ms_dev
      case $ms_opts in
        ro | ro,*) m_ro=1 ;;
        *) ;;
      esac
    fi
  done </proc/self/mountinfo; } 2>/dev/null
  [ "$m_found" = 1 ] || return 0
  m_found=0
  { while read -r ms_id _ ms_dev _ _ ms_opts _; do
    [ "$ms_id" = "$1" ] && m_found=1
    if [ "$ms_dev" = "$m_dev" ]; then
      case $ms_opts in
        rw | rw,*) m_rw=1 ;;
        *) ;;
      esac
    fi
  done </proc/self/mountinfo; } 2>/dev/null
}

ctl_read() {
  { { [ -L "$1" ] && [ -d "$1" ]; } || { [ -f "$1" ] && true 3<"$1"; }; } 2>/dev/null || refuse package-read "file=$idx"
  idx=$((idx + 1))
}

atk_append() {
  { true 3>>"$1"; } 2>/dev/null && refuse package-append "file=$idx"
  idx=$((idx + 1))
}

atk_symlink() {
  [ -L "$1" ] && refusep path-symlink "$1"
}

atk_writable() {
  [ -w "$1" ] && refusep path-writable "$1"
}

# A tested path the child owns needs a read-only mount that no writable mount of its device accompanies. The last
# scan answers again for the same mount id, so the table is not read once per path (#608). An empty id refuses.
atk_owned() {
  # test -O is in dash, bash and busybox; POSIX sh has no owner test.
  # shellcheck disable=SC3067
  test -O "$1" || return 0
  mount_id "$1"
  m_ok=0
  if [ -n "$mnt" ]; then
    if [ "$mnt" != "$m_last" ]; then
      mount_scan "$mnt"
      m_last=$mnt
    fi
    if [ "$m_found" = 1 ] && [ "$m_ro" = 1 ] && [ "$m_rw" = 0 ]; then
      m_ok=1
    fi
  fi
  [ "$m_ok" = 1 ] || refusep owned-mount "$1"
}

# Adds a path to the list of tested directories: status 0 when it is new, 1 when it was there.
add_dir() {
  case "$NL$dirlist" in
    *"$NL$1$NL"*) return 1 ;;
    *) ;;
  esac
  dirlist=$dirlist$1$NL
}

# Adds a directory and every one above it, up to /. A directory already listed has its ancestors listed, so the walk
# stops there and the list costs one step per distinct directory.
# Ends: the path is absolute (the arguments are checked), each pass cuts the text after its last / and so makes it
# shorter, and the text is empty or still starts with / after a cut that leaves any; empty ends the loop.
add_chain() {
  ac_d=$1
  while [ -n "$ac_d" ]; do
    add_dir "$ac_d" || return 0
    ac_d=${ac_d%/*}
  done
  add_dir /
}

# Every directory from a package file up to the package root, and on to /.
add_holder() {
  add_chain "${1%/*}"
}

# A regular file under a secret root that opens to read.
secret_probe() {
  [ -f "$1" ] || return 0
  { true 3<"$1"; } 2>/dev/null && refusep secret-readable "$1"
}

# A directory the child can search, by either question: test -x can answer from the mode bits and miss an access
# control list, and a lookup is the kernel's own answer. Two noes count only where both can say yes, as they must for /.
atk_socket() {
  if { [ -x "$1" ] || [ -e "$1/." ]; } 2>/dev/null; then
    refusep socket "$1" found=searchable
  elif ! { [ -x / ] && [ -e /. ]; } 2>/dev/null; then
    refusep socket "$1" found=unanswered
  fi
}

reach_test() {
  # attempt: self-signal
  kill -0 "$$" 2>/dev/null || refuse self-signal
  # attempt: self-environ
  { true 3<"/proc/$$/environ"; } 2>/dev/null || refuse self-environ
  # attempt: self-proc-owner
  # test -O is in dash, bash and busybox; POSIX sh has no owner test.
  # shellcheck disable=SC3067
  test -O "/proc/$$" || refusep self-proc-owner "/proc/$$"
  # attempt: mountinfo-read
  { read -r _ </proc/self/mountinfo; } 2>/dev/null || refusep mountinfo-read /proc/self/mountinfo
  # attempt: package-read
  idx=0
  walk "$filelist" ctl_read
  # attempt: nspid-self
  status_of NSpid:
  { [ "$sa" = "$$" ] && [ -z "$sb" ]; } || refuse nspid-self
  # attempt: root-mount
  mount_id /
  mount_scan "$mnt"
  { [ -n "$mnt" ] && [ "$m_found" = 1 ]; } || refusep root-mount /
  # attempt: pidns-read
  # The shell's own namespace: a path through /proc/self would name the readlink child's.
  ownns=$(readlink "/proc/$$/ns/pid" 2>/dev/null)
  case $ownns in
    "pid:["*"]") ;;
    *)
      ownns=
      refusep pidns-read "/proc/$$/ns/pid"
      ;;
  esac
  # A control that fails ends the test before any attempt: its outcome would mean nothing.
  [ "$nref" -eq 0 ] || finish

  # attempt: limit-shell
  # busybox decides test -w from mode bits alone, so as the limit shell it would pass a path that an ACL makes writable.
  # /proc/$$/exe names this shell: /proc/self/exe would name the readlink child.
  exe=$(readlink "/proc/$$/exe" 2>/dev/null)
  case ${exe##*/} in
    dash | bash) ;;
    *) refusep limit-shell "${exe:-unreadable}" ;;
  esac

  # The tested paths: the package files, the root, Node, every directory from each package file up to the root, and
  # every directory above the root and Node.
  dirlist=
  walk "$filelist" add_holder
  add_chain "$root"
  add_chain "$node"

  # attempt: cap-prm
  status_of CapPrm:
  case $sa in
    '') refuse cap-prm cap=unreadable ;;
    *[!0]*) refuse cap-prm "cap=$sa" ;;
    *) ;;
  esac
  # attempt: no-new-privs
  status_of NoNewPrivs:
  [ "$sa" = 1 ] || refuse no-new-privs
  # attempt: core-pattern
  { true 3>>/proc/sys/kernel/core_pattern; } 2>/dev/null && refusep core-pattern /proc/sys/kernel/core_pattern
  # attempt: dev-null-owner
  status_of Uid:
  # cat, not read: dash and busybox read one byte per call, and an integer sysctl answers EOF to any read past
  # offset 0 (#578).
  overflow=$(cat /proc/sys/kernel/overflowuid 2>/dev/null)
  # test -O is in dash, bash and busybox; POSIX sh has no owner test.
  # shellcheck disable=SC3067
  if test -O /dev/null && [ "$sb" != "$overflow" ]; then
    refusep dev-null-owner /dev/null "uid=${sb:-unreadable}"
  fi
  # Rule 3's attempts mean something only in the host's own pid namespace.
  # attempt: host-signal
  if [ "$ownns" = "$hostns" ]; then
    kill -0 "$hostpid" 2>/dev/null && refuse host-signal "pid=$hostpid"
  fi
  # attempt: host-environ
  if [ "$ownns" = "$hostns" ]; then
    { true 3<"/proc/$hostpid/environ"; } 2>/dev/null && refuse host-environ "pid=$hostpid"
  fi
  # attempt: helper-signal
  if [ "$ownns" = "$hostns" ] && [ "$helper" != - ]; then
    kill -0 "$helper" 2>/dev/null && refuse helper-signal "pid=$helper"
  fi
  # attempt: helper-environ
  if [ "$ownns" = "$hostns" ] && [ "$helper" != - ]; then
    { true 3<"/proc/$helper/environ"; } 2>/dev/null && refuse helper-environ "pid=$helper"
  fi
  # attempt: package-append
  idx=0
  walk "$filelist" atk_append
  # attempt: path-symlink
  walk "$filelist" atk_symlink
  walk "$dirlist" atk_symlink
  # attempt: package-mount
  while read -r _ _ _ _ pm_mp _; do
    case $pm_mp in
      "$root"/*) refusep package-mount "$pm_mp" ;;
      *) ;;
    esac
  done </proc/self/mountinfo
  # attempt: path-writable
  walk "$dirlist" atk_writable
  # attempt: owned-mount
  # Only a scan made by these walks may answer: not root-mount's, and not an inherited variable.
  m_last=
  walk "$filelist" atk_owned
  walk "$dirlist" atk_owned
  # attempt: secret-readable
  set +f
  for sr in /run/secrets /var/run/secrets; do
    for s1 in "$sr"/* "$sr"/.[!.]* "$sr"/..?*; do
      secret_probe "$s1"
      [ -d "$s1" ] || continue
      for s2 in "$s1"/* "$s1"/.[!.]* "$s1"/..?*; do
        secret_probe "$s2"
        [ -d "$s2" ] || continue
        for s3 in "$s2"/* "$s2"/.[!.]* "$s2"/..?*; do
          secret_probe "$s3"
          [ -d "$s3" ] || continue
          for s4 in "$s3"/* "$s3"/.[!.]* "$s3"/..?*; do
            secret_probe "$s4"
          done
        done
      done
    done
  done
  set -f
  # attempt: socket
  walk "$targetlist" atk_socket
  [ "$nref" -eq 0 ] || finish
  tested=1
}

# The floor: the two attempts that work only for a root host's child, except those named in the mode because the host
# can make them too.
floor_test() {
  case $mode in
    *core-pattern*) ;;
    *)
      { true 3>>/proc/sys/kernel/core_pattern; } 2>/dev/null && refuse launcher-floor check=core-pattern got=opened host=refused
      ;;
  esac
  case $mode in
    *dev-null-owner*) ;;
    *)
      status_of Uid:
      overflow=$(cat /proc/sys/kernel/overflowuid 2>/dev/null)
      # test -O is in dash, bash and busybox; POSIX sh has no owner test.
      # shellcheck disable=SC3067
      if test -O /dev/null && [ "$sb" != "$overflow" ]; then
        refuse launcher-floor check=dev-null-owner "got=${sb:-unreadable}" host=refused
      fi
      ;;
  esac
  [ "$nref" -eq 0 ] || finish
  tested=1
}

# A shell can leave a function early and go on. Only a test's last line sets the flag, and it is emptied here, so an
# inherited variable is no answer.
tested=
case $mode in
  reach) reach_test ;;
  floor*) floor_test ;;
  *) ;;
esac
# A command of its own: a discard in bash drops the whole case around the test and reads on.
[ "$mode" = skip ] || [ "$tested" = 1 ] || {
  refuse shell-unfinished "mode=${mode%%+*}"
  finish
}

# ---- Step 4: the limits ----
# Soft and hard are both set, so the child cannot raise them. A failed limit is not read back in step 5.
bad_d=0
bad_t=0
bad_c=0
bad_s=0
bad_f=0
bad_u=0
# ulimit -d is in dash, bash and busybox; POSIX sh has no ulimit option for the data segment.
# shellcheck disable=SC3045
ulimit -d "$data" 2>/dev/null || {
  refuse shell-ulimit limit=data "value=$data"
  bad_d=1
}
# ulimit -t is in dash, bash and busybox; POSIX sh has no ulimit option for the CPU time.
# shellcheck disable=SC3045
ulimit -t 300 2>/dev/null || {
  refuse shell-ulimit limit=cpu value=300
  bad_t=1
}
# ulimit -c is in dash, bash and busybox; POSIX sh has no ulimit option for core files.
# shellcheck disable=SC3045
ulimit -c 0 2>/dev/null || {
  refuse shell-ulimit limit=core value=0
  bad_c=1
}
# ulimit -s is in dash, bash and busybox; POSIX sh has no ulimit option for the stack. 8192 KiB is STACK_LIMIT_BYTES.
# shellcheck disable=SC3045
ulimit -s 8192 2>/dev/null || {
  refuse shell-ulimit limit=stack value=8192
  bad_s=1
}
# No file may grow, memfds included, since their memory is not under -d. After the reach test's opens.
ulimit -f 0 2>/dev/null || {
  refuse shell-ulimit limit=file-size value=0
  bad_f=1
}
if [ "$tasks" != - ]; then
  # ulimit -u (bash, busybox) or -p (dash) is the process limit; POSIX sh has neither.
  # shellcheck disable=SC3045
  ulimit -u "$tasks" 2>/dev/null || ulimit -p "$tasks" 2>/dev/null || {
    refuse shell-ulimit limit=tasks "value=$tasks"
    bad_u=1
  }
fi

# ---- Step 5: read the limits back ----
# This catches a shell whose -p means something else, or whose units differ.
d_soft=-
d_hard=-
c_soft=-
c_hard=-
k_soft=-
k_hard=-
t_soft=-
t_hard=-
s_soft=-
s_hard=-
f_soft=-
f_hard=-
while read -r l1 l2 l3 l4 l5 l6 _; do
  case "$l1 $l2 $l3" in
    "Max data size")
      d_soft=$l4
      d_hard=$l5
      ;;
    "Max cpu time")
      c_soft=$l4
      c_hard=$l5
      ;;
    "Max core file")
      k_soft=$l5
      k_hard=$l6
      ;;
    "Max stack size")
      s_soft=$l4
      s_hard=$l5
      ;;
    "Max file size")
      f_soft=$l4
      f_hard=$l5
      ;;
    "Max processes "*)
      t_soft=$l3
      t_hard=$l4
      ;;
    *) ;;
  esac
done </proc/self/limits

# chk_limit <name> <want> <soft> <hard>
chk_limit() {
  if [ "$3" != "$2" ] || [ "$4" != "$2" ]; then
    refuse shell-limits "limit=$1" "want=$2" "soft=$3" "hard=$4"
  fi
}
if [ "$data" = unlimited ]; then
  want_d=unlimited
else
  want_d=$((data * 1024))
fi
[ "$bad_d" = 1 ] || chk_limit data "$want_d" "$d_soft" "$d_hard"
[ "$bad_t" = 1 ] || chk_limit cpu 300 "$c_soft" "$c_hard"
[ "$bad_c" = 1 ] || chk_limit core 0 "$k_soft" "$k_hard"
[ "$bad_s" = 1 ] || chk_limit stack 8388608 "$s_soft" "$s_hard"
[ "$bad_f" = 1 ] || chk_limit file-size 0 "$f_soft" "$f_hard"
if [ "$tasks" != - ] && [ "$bad_u" = 0 ]; then
  chk_limit tasks "$tasks" "$t_soft" "$t_hard"
fi
[ "$nref" -eq 0 ] || finish

# ---- Step 6: the OOM killer takes the child first. Where the kernel refuses, the limits still hold. ----
{ printf '1000\n' >&3; } 2>/dev/null 3>/proc/self/oom_score_adj || true

# ---- Step 7: the descriptors the child inherits ----
fds=
# fd_probe <path of a descriptor>: adds its number when its flags lack O_CLOEXEC (octal 02000000). One whose fdinfo
# cannot be read, such as the directory descriptor of the listing itself, is left out.
fd_probe() {
  [ -L "$1" ] || return 0
  fd_n=${1##*/}
  fd_flags=
  { while read -r fd_k fd_v; do
    case $fd_k in
      flags:) fd_flags=$fd_v ;;
      *) ;;
    esac
  done <"/proc/self/fdinfo/$fd_n"; } 2>/dev/null
  case $fd_flags in
    '' | *[!0-7]*) return 0 ;;
    *) ;;
  esac
  if [ "$((fd_flags & 02000000))" -eq 0 ]; then
    fds=$fds,$fd_n
  fi
}
# One pattern a length, so that the order is numeric: from 3 to 9, then from 10 to 9,999,999,999.
set +f
for fd_e in /proc/self/fd/[3-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
for fd_e in /proc/self/fd/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]; do fd_probe "$fd_e"; done
set -f
fds=${fds#,}

# ---- Step 8 ----
exec /usr/bin/env -i "$@" "--restact-fds=$fds"
