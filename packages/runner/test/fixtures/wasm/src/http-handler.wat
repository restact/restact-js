(module
  (import "rest-act:plugin/request@0.1.0" "method" (func $method (param i32)))
  (import "rest-act:plugin/request@0.1.0" "header" (func $header (param i32 i32 i32)))
  (import "rest-act:plugin/response@0.1.0" "set-status" (func $set_status (param i32 i32)))
  (import "rest-act:plugin/response@0.1.0" "set-content-type" (func $set_ct (param i32 i32 i32)))
  (memory (export "memory") 2)
  (global $heap (mut i32) (i32.const 64))
  ;; Constants live well above the heap, which the small inputs here never reach.
  (data (i32.const 32768) "fine")
  (data (i32.const 32772) "invalid-verb-response")
  (data (i32.const 32793) "forged")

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

  (func $ok (param $r i32) (param $p i32) (param $n i32) (result i32)
    (i32.store8 (local.get $r) (i32.const 0))
    (i32.store offset=4 (local.get $r) (local.get $p))
    (i32.store offset=8 (local.get $r) (local.get $n))
    (local.get $r))

  ;; An invocation-error lowered at t+4 (code ptr, len, message ptr, len) is this export's own err at r.
  (func $err_from (param $r i32) (param $t i32) (result i32)
    (i32.store8 (local.get $r) (i32.const 1))
    (i32.store offset=4 (local.get $r) (i32.load offset=4 (local.get $t)))
    (i32.store offset=8 (local.get $r) (i32.load offset=8 (local.get $t)))
    (i32.store offset=12 (local.get $r) (i32.load offset=12 (local.get $t)))
    (i32.store offset=16 (local.get $r) (i32.load offset=16 (local.get $t)))
    (local.get $r))

  (func (export "invoke") (param $p i32) (param $n i32) (result i32)
    (local $r i32) (local $t i32) (local $op i32)
    (local.set $r (call $alloc (i32.const 20)))
    (local.set $t (call $alloc (i32.const 20)))
    (local.set $op (i32.load8_u (local.get $p)))

    ;; 0: the request method
    (if (i32.eqz (local.get $op))
      (then
        (call $method (local.get $t))
        (return (call $ok (local.get $r) (i32.load (local.get $t)) (i32.load offset=4 (local.get $t))))))

    ;; 1: set-status(u16 LE at 1), the error ignored; the body is bytes 3 on
    (if (i32.eq (local.get $op) (i32.const 1))
      (then
        (call $set_status (i32.load16_u offset=1 (local.get $p)) (local.get $t))
        (return (call $ok (local.get $r) (i32.add (local.get $p) (i32.const 3)) (i32.sub (local.get $n) (i32.const 3))))))

    ;; 2: set-content-type(bytes 1 on), the error ignored
    (if (i32.eq (local.get $op) (i32.const 2))
      (then
        (call $set_ct (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1)) (local.get $t))
        (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))

    ;; 3: header(bytes 1 on): some v returns v, none an empty body, err e returns e
    (if (i32.eq (local.get $op) (i32.const 3))
      (then
        (call $header (i32.add (local.get $p) (i32.const 1)) (i32.sub (local.get $n) (i32.const 1)) (local.get $t))
        (if (i32.load8_u (local.get $t)) (then (return (call $err_from (local.get $r) (local.get $t)))))
        (if (i32.eqz (i32.load8_u offset=4 (local.get $t)))
          (then (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))
        (return (call $ok (local.get $r) (i32.load offset=8 (local.get $t)) (i32.load offset=12 (local.get $t))))))

    ;; 4: set-status(u16 LE at 1); an error is returned, else an empty body
    (if (i32.eq (local.get $op) (i32.const 4))
      (then
        (call $set_status (i32.load16_u offset=1 (local.get $p)) (local.get $t))
        (if (i32.load8_u (local.get $t)) (then (return (call $err_from (local.get $r) (local.get $t)))))
        (return (call $ok (local.get $r) (local.get $p) (i32.const 0)))))

    ;; 5: a refused 101, then 200: the first refusal must stick
    (if (i32.eq (local.get $op) (i32.const 5))
      (then
        (call $set_status (i32.const 101) (local.get $t))
        (call $set_status (i32.const 200) (local.get $t))
        (return (call $ok (local.get $r) (i32.const 32768) (i32.const 4)))))

    ;; 6: a refused 101, then a trap
    (if (i32.eq (local.get $op) (i32.const 6))
      (then
        (call $set_status (i32.const 101) (local.get $t))
        unreachable))

    ;; 7 (and any other byte): forge invalid-verb-response without calling a setter
    (i32.store8 (local.get $r) (i32.const 1))
    (i32.store offset=4 (local.get $r) (i32.const 32772))
    (i32.store offset=8 (local.get $r) (i32.const 21))
    (i32.store offset=12 (local.get $r) (i32.const 32793))
    (i32.store offset=16 (local.get $r) (i32.const 6))
    (local.get $r))
)
