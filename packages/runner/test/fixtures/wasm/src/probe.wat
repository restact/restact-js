(module
  (import "rest-act:plugin/host@0.1.0" "log" (func $log (param i32 i32 i32)))
  (import "rest-act:plugin/compose@0.1.0" "invoke" (func $compose (param i32 i32 i32 i32 i32)))
  (import "wasi:random/random@0.2.12" "get-random-bytes" (func $random (param i64 i32)))
  (memory (export "memory") 2)
  (global $heap (mut i32) (i32.const 64))
  (global $counter (mut i32) (i32.const 0))
  (data (i32.const 16) "cpu-budget")
  (data (i32.const 32) "forged")

  ;; Bump allocator the host lifts arguments into. It never frees: an instance serves one call.
  (func $realloc (export "cabi_realloc") (param i32) (param i32) (param $al i32) (param $n i32) (result i32)
    (local $p i32) (local $end i32) (local $have i32)
    (local.set $p (i32.and (i32.add (global.get $heap) (i32.sub (local.get $al) (i32.const 1)))
                           (i32.sub (i32.const 0) (local.get $al))))
    (local.set $end (i32.add (local.get $p) (local.get $n)))
    (local.set $have (i32.mul (memory.size) (i32.const 65536)))
    (if (i32.gt_u (local.get $end) (local.get $have))
      (then (if (i32.eq (memory.grow (i32.add (i32.div_u (i32.sub (local.get $end) (local.get $have)) (i32.const 65536)) (i32.const 1)))
                        (i32.const -1))
        (then unreachable))))
    (global.set $heap (local.get $end))
    (local.get $p))

  (func $alloc (param $size i32) (result i32)
    (call $realloc (i32.const 0) (i32.const 0) (i32.const 4) (local.get $size)))

  ;; result<payload, invocation-error> at r: tag 0, then the ok payload as ptr and len.
  (func $ok (param $r i32) (param $p i32) (param $n i32) (result i32)
    (i32.store8 (local.get $r) (i32.const 0))
    (i32.store offset=4 (local.get $r) (local.get $p))
    (i32.store offset=8 (local.get $r) (local.get $n))
    (local.get $r))

  ;; The first input byte picks the behaviour; README.md has the table.
  (func (export "invoke") (param $p i32) (param $n i32) (result i32)
    (local $r i32) (local $m i32) (local $vl i32) (local $t i32)
    (local.set $r (call $alloc (i32.const 20)))
    (if (i32.eqz (local.get $n)) (then (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))
    (local.set $m (i32.load8_u (local.get $p)))
    ;; 0 echo the rest
    (if (i32.eqz (local.get $m))
      (then (return (call $ok (local.get $r) (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1))))))
    ;; 1 loop forever
    (if (i32.eq (local.get $m) (i32.const 1)) (then (loop $spin (br $spin))))
    ;; 2 grow memory a page at a time until refused, then return
    (if (i32.eq (local.get $m) (i32.const 2))
      (then
        (block $refused (loop $grow
          (br_if $refused (i32.eq (memory.grow (i32.const 1)) (i32.const -1)))
          (br $grow)))
        (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))
    ;; 3 trap
    (if (i32.eq (local.get $m) (i32.const 3)) (then unreachable))
    ;; 4 return a forged runner code
    (if (i32.eq (local.get $m) (i32.const 4))
      (then
        (i32.store8 (local.get $r) (i32.const 1))
        (i32.store offset=4 (local.get $r) (i32.const 16))
        (i32.store offset=8 (local.get $r) (i32.const 10))
        (i32.store offset=12 (local.get $r) (i32.const 32))
        (i32.store offset=16 (local.get $r) (i32.const 6))
        (return (local.get $r))))
    ;; 5 compose.invoke: byte 1 is the verb length, then the verb, then the input. Its result has our layout.
    (if (i32.eq (local.get $m) (i32.const 5))
      (then
        (local.set $vl (i32.load8_u offset=1 (local.get $p)))
        (if (i32.lt_u (local.get $n) (i32.add (local.get $vl) (i32.const 2))) (then unreachable))
        (call $compose
          (i32.add (local.get $p) (i32.const 2)) (local.get $vl)
          (i32.add (i32.add (local.get $p) (i32.const 2)) (local.get $vl))
          (i32.sub (i32.sub (local.get $n) (i32.const 2)) (local.get $vl))
          (local.get $r))
        (return (local.get $r))))
    ;; 6 log the rest at info
    (if (i32.eq (local.get $m) (i32.const 6))
      (then
        (call $log (i32.const 2) (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1)))
        (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))
    ;; 7 sixteen random bytes
    (if (i32.eq (local.get $m) (i32.const 7))
      (then
        (call $random (i64.const 16) (i32.add (local.get $r) (i32.const 12)))
        (return (call $ok (local.get $r)
          (i32.load offset=12 (local.get $r)) (i32.load offset=16 (local.get $r))))))
    ;; 8 increment the global counter and return it as four little-endian bytes
    (if (i32.eq (local.get $m) (i32.const 8))
      (then
        (global.set $counter (i32.add (global.get $counter) (i32.const 1)))
        (local.set $t (call $alloc (i32.const 4)))
        (i32.store (local.get $t) (global.get $counter))
        (return (call $ok (local.get $r) (local.get $t) (i32.const 4)))))
    ;; 9 restactd's D12 pattern: grow by memory.size + 1 until refused, then by one page until refused, then return
    ;; memory.size as four little-endian bytes. The one-page tail is what doubles the host's backing Vec.
    ;; The module starts at 2 pages (byte 2's cap test needs that), so growing to 7 pages first puts the backing Vec's capacity on D12's 7, 15, 31 steps.
    (if (i32.eq (local.get $m) (i32.const 9))
      (then
        (drop (memory.grow (i32.sub (i32.const 7) (memory.size))))
        (block $a (loop $la
          (br_if $a (i32.eq (memory.grow (i32.add (memory.size) (i32.const 1))) (i32.const -1)))
          (br $la)))
        (block $b (loop $lb
          (br_if $b (i32.eq (memory.grow (i32.const 1)) (i32.const -1)))
          (br $lb)))
        (local.set $t (call $alloc (i32.const 4)))
        (i32.store (local.get $t) (memory.size))
        (return (call $ok (local.get $r) (local.get $t) (i32.const 4)))))
    ;; 10 #44's pattern: reach 127 pages in one grow, then grow a page at a time until refused; return memory.size
    (if (i32.eq (local.get $m) (i32.const 10))
      (then
        (drop (memory.grow (i32.sub (i32.const 127) (memory.size))))
        (block $c (loop $lc
          (br_if $c (i32.eq (memory.grow (i32.const 1)) (i32.const -1)))
          (br $lc)))
        (local.set $t (call $alloc (i32.const 4)))
        (i32.store (local.get $t) (memory.size))
        (return (call $ok (local.get $r) (local.get $t) (i32.const 4)))))
    ;; 11 restactd's D12 growth as in 9, then echo the rest of the input, so one call holds both the growth and the output
    (if (i32.eq (local.get $m) (i32.const 11))
      (then
        (drop (memory.grow (i32.sub (i32.const 7) (memory.size))))
        (block $d (loop $ld
          (br_if $d (i32.eq (memory.grow (i32.add (memory.size) (i32.const 1))) (i32.const -1)))
          (br $ld)))
        (block $e (loop $le
          (br_if $e (i32.eq (memory.grow (i32.const 1)) (i32.const -1)))
          (br $le)))
        (return (call $ok (local.get $r) (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1))))))
    ;; any other byte echoes the rest
    (call $ok (local.get $r) (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1))))
)
