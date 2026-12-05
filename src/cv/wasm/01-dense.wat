;; ---------------------------------------------------------------------------
;; 01-dense.wat: pixel stage. All image-wide work is SIMD (16 u8 / 8 i16 lanes per step).
;;   RGBA -> luma -> [1 2 1]x[1 2 1] smooth -> ChESS-style saddle response -> NMS + sub-pixel saddles
;; ---------------------------------------------------------------------------

  (func $luma4 (param $v v128) (result v128)
    (i32x4.shr_u
      (i32x4.add
        (i32x4.add
          (i32x4.add
            (i32x4.mul (v128.and (local.get $v) (v128.const i32x4 255 255 255 255)) (v128.const i32x4 77 77 77 77))
            (i32x4.mul (v128.and (i32x4.shr_u (local.get $v) (i32.const 8)) (v128.const i32x4 255 255 255 255)) (v128.const i32x4 150 150 150 150)))
          (i32x4.mul (v128.and (i32x4.shr_u (local.get $v) (i32.const 16)) (v128.const i32x4 255 255 255 255)) (v128.const i32x4 29 29 29 29)))
        (v128.const i32x4 128 128 128 128))
      (i32.const 8)))

  ;; RGBA8 (OFF_RGBA) -> luma u8 (OFF_GRAY), 16 pixels per iteration
  (func $rgba_to_gray (export "rgba_to_gray") (param $w i32) (param $h i32)
    (local $i i32) (local $n i32) (local $s i32) (local $p i32)
    (local $a v128) (local $b v128)
    (local.set $n (i32.mul (local.get $w) (local.get $h)))
    (block $done
      (loop $vec
        (br_if $done (i32.gt_u (i32.add (local.get $i) (i32.const 16)) (local.get $n)))
        (local.set $s (i32.add (i32.const {{OFF_RGBA}}) (i32.shl (local.get $i) (i32.const 2))))
        (local.set $a (i16x8.narrow_i32x4_u
          (call $luma4 (v128.load align=1 (local.get $s)))
          (call $luma4 (v128.load offset=16 align=1 (local.get $s)))))
        (local.set $b (i16x8.narrow_i32x4_u
          (call $luma4 (v128.load offset=32 align=1 (local.get $s)))
          (call $luma4 (v128.load offset=48 align=1 (local.get $s)))))
        (v128.store offset={{OFF_GRAY}} align=1 (local.get $i) (i8x16.narrow_i16x8_u (local.get $a) (local.get $b)))
        (local.set $i (i32.add (local.get $i) (i32.const 16)))
        (br $vec)))
    (block $done2
      (loop $tail
        (br_if $done2 (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $p (i32.load offset={{OFF_RGBA}} (i32.shl (local.get $i) (i32.const 2))))
        (i32.store8 offset={{OFF_GRAY}} (local.get $i)
          (i32.shr_u
            (i32.add
              (i32.add
                (i32.add (i32.mul (i32.and (local.get $p) (i32.const 255)) (i32.const 77))
                         (i32.mul (i32.and (i32.shr_u (local.get $p) (i32.const 8)) (i32.const 255)) (i32.const 150)))
                (i32.mul (i32.and (i32.shr_u (local.get $p) (i32.const 16)) (i32.const 255)) (i32.const 29)))
              (i32.const 128))
            (i32.const 8)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $tail))))

  ;; [1 2 1]/4 separable smooth using rounding byte averages: GRAY -> TMP (rows) -> SMOOTH (columns)
  (func $smooth (export "smooth") (param $w i32) (param $h i32)
    (local $i i32) (local $n i32) (local $end i32)
    (local.set $n (i32.mul (local.get $w) (local.get $h)))
    (loop $hp
      (v128.store offset={{OFF_TMP}} align=1 (local.get $i)
        (i8x16.avgr_u
          (i8x16.avgr_u
            (v128.load offset={{OFF_GRAY_M1}} align=1 (local.get $i))
            (v128.load offset={{OFF_GRAY_P1}} align=1 (local.get $i)))
          (v128.load offset={{OFF_GRAY}} align=1 (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 16)))
      (br_if $hp (i32.lt_u (local.get $i) (local.get $n))))
    (local.set $i (local.get $w))
    (local.set $end (i32.mul (i32.sub (local.get $h) (i32.const 1)) (local.get $w)))
    (loop $vp
      (v128.store offset={{OFF_SMOOTH}} align=1 (local.get $i)
        (i8x16.avgr_u
          (i8x16.avgr_u
            (v128.load offset={{OFF_TMP}} align=1 (i32.sub (local.get $i) (local.get $w)))
            (v128.load offset={{OFF_TMP}} align=1 (i32.add (local.get $i) (local.get $w))))
          (v128.load offset={{OFF_TMP}} align=1 (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 16)))
      (br_if $vp (i32.lt_u (local.get $i) (local.get $end))))
    ;; first / last row (the vector loop may have scribbled over the tail of the last one)
    (memory.copy (i32.const {{OFF_SMOOTH}}) (i32.const {{OFF_TMP}}) (local.get $w))
    (memory.copy
      (i32.add (i32.const {{OFF_SMOOTH}}) (local.get $end))
      (i32.add (i32.const {{OFF_TMP}}) (local.get $end))
      (local.get $w)))

  ;; ChESS-like saddle response, 8 pixels / step (i16x8). Ring: cardinal radius r, diagonal radius dg ~ r/sqrt2.
  ;;   SR = |(E+W)-(N+S)| + |(NE+SW)-(NW+SE)|   (180-degree symmetric, 90-degree antisymmetric -> X-junction)
  ;;   DR = |E-W| + |N-S| + |NE-SW| + |NW-SE|   (edge / corner penalty)
  ;;   MR = |sum(ring) - 8*C| / 2               (thin stroke / blob penalty)
  ;;   score = SR - DR/2 - MR
  (func $chess_response (export "chess_response") (param $w i32) (param $h i32)
    (local $r i32) (local $dg i32) (local $i i32) (local $end i32) (local $p i32) (local $y i32)
    (local $or i32) (local $od i32) (local $ow i32)
    (local $e v128) (local $wv v128) (local $n v128) (local $s v128) (local $ne v128) (local $nw v128) (local $se v128) (local $sw v128) (local $c v128)
    (local $sr v128) (local $dr v128) (local $mr v128)
    (local.set $r (call $pI (i32.const 52)))
    (local.set $dg (i32.shr_u (i32.add (i32.mul (local.get $r) (i32.const 181)) (i32.const 128)) (i32.const 8)))
    (if (i32.lt_s (local.get $dg) (i32.const 1)) (then (local.set $dg (i32.const 1))))
    (local.set $ow (i32.mul (local.get $r) (local.get $w)))
    (local.set $od (i32.mul (local.get $dg) (local.get $w)))
    (local.set $i (i32.mul (local.get $r) (local.get $w)))
    (local.set $end (i32.mul (i32.sub (local.get $h) (local.get $r)) (local.get $w)))
    (loop $px
      (local.set $p (i32.add (i32.const {{OFF_SMOOTH}}) (local.get $i)))
      (local.set $c (v128.load8x8_u align=1 (local.get $p)))
      (local.set $e (v128.load8x8_u align=1 (i32.add (local.get $p) (local.get $r))))
      (local.set $wv (v128.load8x8_u align=1 (i32.sub (local.get $p) (local.get $r))))
      (local.set $n (v128.load8x8_u align=1 (i32.sub (local.get $p) (local.get $ow))))
      (local.set $s (v128.load8x8_u align=1 (i32.add (local.get $p) (local.get $ow))))
      (local.set $ne (v128.load8x8_u align=1 (i32.add (i32.sub (local.get $p) (local.get $od)) (local.get $dg))))
      (local.set $nw (v128.load8x8_u align=1 (i32.sub (i32.sub (local.get $p) (local.get $od)) (local.get $dg))))
      (local.set $se (v128.load8x8_u align=1 (i32.add (i32.add (local.get $p) (local.get $od)) (local.get $dg))))
      (local.set $sw (v128.load8x8_u align=1 (i32.sub (i32.add (local.get $p) (local.get $od)) (local.get $dg))))
      (local.set $sr (i16x8.add
        (i16x8.abs (i16x8.sub (i16x8.add (local.get $e) (local.get $wv)) (i16x8.add (local.get $n) (local.get $s))))
        (i16x8.abs (i16x8.sub (i16x8.add (local.get $ne) (local.get $sw)) (i16x8.add (local.get $nw) (local.get $se))))))
      (local.set $dr (i16x8.add
        (i16x8.add
          (i16x8.abs (i16x8.sub (local.get $e) (local.get $wv)))
          (i16x8.abs (i16x8.sub (local.get $n) (local.get $s))))
        (i16x8.add
          (i16x8.abs (i16x8.sub (local.get $ne) (local.get $sw)))
          (i16x8.abs (i16x8.sub (local.get $nw) (local.get $se))))))
      (local.set $mr (i16x8.shr_u
        (i16x8.abs (i16x8.sub
          (i16x8.add
            (i16x8.add (i16x8.add (local.get $e) (local.get $wv)) (i16x8.add (local.get $n) (local.get $s)))
            (i16x8.add (i16x8.add (local.get $ne) (local.get $nw)) (i16x8.add (local.get $se) (local.get $sw))))
          (i16x8.shl (local.get $c) (i32.const 3))))
        (i32.const 1)))
      (v128.store offset={{OFF_RESP}} align=1 (i32.shl (local.get $i) (i32.const 1))
        (i16x8.sub
          (i16x8.sub (local.get $sr) (i16x8.shr_u (local.get $dr) (i32.const 1)))
          (local.get $mr)))
      (local.set $i (i32.add (local.get $i) (i32.const 8)))
      (br_if $px (i32.lt_u (local.get $i) (local.get $end))))
    ;; zero the margins (top / bottom rows, left / right columns)
    (memory.fill (i32.const {{OFF_RESP}}) (i32.const 0) (i32.shl (i32.mul (local.get $r) (local.get $w)) (i32.const 1)))
    (memory.fill
      (i32.add (i32.const {{OFF_RESP}}) (i32.shl (i32.mul (i32.sub (local.get $h) (local.get $r)) (local.get $w)) (i32.const 1)))
      (i32.const 0)
      (i32.add (i32.shl (i32.mul (local.get $r) (local.get $w)) (i32.const 1)) (i32.const 32)))
    (local.set $y (local.get $r))
    (loop $rows
      (memory.fill
        (i32.add (i32.const {{OFF_RESP}}) (i32.shl (i32.mul (local.get $y) (local.get $w)) (i32.const 1)))
        (i32.const 0) (i32.shl (local.get $r) (i32.const 1)))
      (memory.fill
        (i32.add (i32.const {{OFF_RESP}}) (i32.shl (i32.sub (i32.add (i32.mul (local.get $y) (local.get $w)) (local.get $w)) (local.get $r)) (i32.const 1)))
        (i32.const 0) (i32.shl (local.get $r) (i32.const 1)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $rows (i32.lt_s (local.get $y) (i32.sub (local.get $h) (local.get $r))))))

  (func $px (param $x i32) (param $y i32) (param $w i32) (result i32)
    (i32.load8_u offset={{OFF_SMOOTH}} (i32.add (i32.mul (local.get $y) (local.get $w)) (local.get $x))))

  (func $rp (param $x i32) (param $y i32) (param $w i32) (result i32)
    (i32.load16_s offset={{OFF_RESP}} (i32.shl (i32.add (i32.mul (local.get $y) (local.get $w)) (local.get $x)) (i32.const 1))))

  ;; NMS + asymmetry test + 5x5 quadratic sub-pixel fit + exact crossing axes (Vieta, no trig) for one response peak.
  (func $try_saddle (param $x i32) (param $y i32) (param $w i32) (param $r i32) (param $dg i32) (param $nms i32) (param $maxAsym f64)
    (local $v i32) (local $dx i32) (local $dy i32) (local $u i32) (local $n i32) (local $rec i32)
    (local $e i32) (local $wv i32) (local $nn i32) (local $s i32) (local $ne i32) (local $nw i32) (local $se i32) (local $sw i32)
    (local $sr i32) (local $dr i32) (local $i i32) (local $j i32) (local $p i32)
    (local $s0 i32) (local $sx i32) (local $sy i32) (local $sxx i32) (local $syy i32) (local $sxy i32)
    (local $c0 f64) (local $c1 f64) (local $c2 f64) (local $c3 f64) (local $c4 f64) (local $det f64) (local $ox f64) (local $oy f64)
    (local $disc f64) (local $q f64) (local $u0x f64) (local $u0y f64) (local $u1x f64) (local $u1y f64) (local $l f64) (local $p0 f64)
    (local.set $n (global.get $nSad))
    (if (i32.ge_s (local.get $n) (i32.const {{MAX_SADDLES}})) (then (return)))
    (local.set $v (call $rp (local.get $x) (local.get $y) (local.get $w)))
    ;; non-maximum suppression (deterministic tie break)
    (local.set $dy (i32.sub (i32.const 0) (local.get $nms)))
    (loop $ny
      (local.set $dx (i32.sub (i32.const 0) (local.get $nms)))
      (loop $nx
        (if (i32.or (local.get $dx) (local.get $dy))
          (then
            (local.set $u (call $rp (i32.add (local.get $x) (local.get $dx)) (i32.add (local.get $y) (local.get $dy)) (local.get $w)))
            (if (i32.or (i32.gt_s (local.get $u) (local.get $v))
                  (i32.and (i32.eq (local.get $u) (local.get $v))
                    (i32.or (i32.lt_s (local.get $dy) (i32.const 0))
                      (i32.and (i32.eqz (local.get $dy)) (i32.lt_s (local.get $dx) (i32.const 0))))))
              (then (return)))))
        (local.set $dx (i32.add (local.get $dx) (i32.const 1)))
        (br_if $nx (i32.le_s (local.get $dx) (local.get $nms))))
      (local.set $dy (i32.add (local.get $dy) (i32.const 1)))
      (br_if $ny (i32.le_s (local.get $dy) (local.get $nms))))
    ;; ring samples for the asymmetry test + contrast estimate
    (local.set $e (call $px (i32.add (local.get $x) (local.get $r)) (local.get $y) (local.get $w)))
    (local.set $wv (call $px (i32.sub (local.get $x) (local.get $r)) (local.get $y) (local.get $w)))
    (local.set $nn (call $px (local.get $x) (i32.sub (local.get $y) (local.get $r)) (local.get $w)))
    (local.set $s (call $px (local.get $x) (i32.add (local.get $y) (local.get $r)) (local.get $w)))
    (local.set $ne (call $px (i32.add (local.get $x) (local.get $dg)) (i32.sub (local.get $y) (local.get $dg)) (local.get $w)))
    (local.set $nw (call $px (i32.sub (local.get $x) (local.get $dg)) (i32.sub (local.get $y) (local.get $dg)) (local.get $w)))
    (local.set $se (call $px (i32.add (local.get $x) (local.get $dg)) (i32.add (local.get $y) (local.get $dg)) (local.get $w)))
    (local.set $sw (call $px (i32.sub (local.get $x) (local.get $dg)) (i32.add (local.get $y) (local.get $dg)) (local.get $w)))
    (local.set $sr (i32.add
      (call $iabs (i32.sub (i32.add (local.get $e) (local.get $wv)) (i32.add (local.get $nn) (local.get $s))))
      (call $iabs (i32.sub (i32.add (local.get $ne) (local.get $sw)) (i32.add (local.get $nw) (local.get $se))))))
    (local.set $dr (i32.add
      (i32.add (call $iabs (i32.sub (local.get $e) (local.get $wv))) (call $iabs (i32.sub (local.get $nn) (local.get $s))))
      (i32.add (call $iabs (i32.sub (local.get $ne) (local.get $sw))) (call $iabs (i32.sub (local.get $nw) (local.get $se))))))
    (if (f64.gt (f64.convert_i32_s (local.get $dr))
          (f64.mul (local.get $maxAsym) (f64.add (f64.convert_i32_s (local.get $sr)) (f64.const 1))))
      (then (return)))
    ;; 5x5 least-squares quadratic I = c0 x^2 + c1 xy + c2 y^2 + c3 x + c4 y + c5 (closed form on the symmetric grid)
    (local.set $j (i32.const -2))
    (loop $qj
      (local.set $i (i32.const -2))
      (loop $qi
        (local.set $p (call $px (i32.add (local.get $x) (local.get $i)) (i32.add (local.get $y) (local.get $j)) (local.get $w)))
        (local.set $s0 (i32.add (local.get $s0) (local.get $p)))
        (local.set $sx (i32.add (local.get $sx) (i32.mul (local.get $i) (local.get $p))))
        (local.set $sy (i32.add (local.get $sy) (i32.mul (local.get $j) (local.get $p))))
        (local.set $sxx (i32.add (local.get $sxx) (i32.mul (i32.mul (local.get $i) (local.get $i)) (local.get $p))))
        (local.set $syy (i32.add (local.get $syy) (i32.mul (i32.mul (local.get $j) (local.get $j)) (local.get $p))))
        (local.set $sxy (i32.add (local.get $sxy) (i32.mul (i32.mul (local.get $i) (local.get $j)) (local.get $p))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $qi (i32.le_s (local.get $i) (i32.const 2))))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br_if $qj (i32.le_s (local.get $j) (i32.const 2))))
    (local.set $c0 (f64.div (f64.convert_i32_s (i32.sub (local.get $sxx) (i32.shl (local.get $s0) (i32.const 1)))) (f64.const 70)))
    (local.set $c2 (f64.div (f64.convert_i32_s (i32.sub (local.get $syy) (i32.shl (local.get $s0) (i32.const 1)))) (f64.const 70)))
    (local.set $c1 (f64.div (f64.convert_i32_s (local.get $sxy)) (f64.const 100)))
    (local.set $c3 (f64.div (f64.convert_i32_s (local.get $sx)) (f64.const 50)))
    (local.set $c4 (f64.div (f64.convert_i32_s (local.get $sy)) (f64.const 50)))
    (local.set $det (f64.sub (f64.mul (f64.const 4) (f64.mul (local.get $c0) (local.get $c2))) (f64.mul (local.get $c1) (local.get $c1))))
    (if (f64.ge (local.get $det) (f64.const -0.25)) (then (return)))
    (local.set $ox (f64.neg (f64.div
      (f64.sub (f64.mul (f64.mul (f64.const 2) (local.get $c2)) (local.get $c3)) (f64.mul (local.get $c1) (local.get $c4)))
      (local.get $det))))
    (local.set $oy (f64.neg (f64.div
      (f64.sub (f64.mul (f64.mul (f64.const 2) (local.get $c0)) (local.get $c4)) (f64.mul (local.get $c1) (local.get $c3)))
      (local.get $det))))
    (if (i32.or (f64.gt (f64.abs (local.get $ox)) (f64.const 1.35)) (f64.gt (f64.abs (local.get $oy)) (f64.const 1.35)))
      (then (return)))
    ;; zero-crossing directions of the quadratic form: roots of c0 t^2 + c1 t + c2
    (local.set $disc (f64.sqrt (f64.neg (local.get $det))))
    (local.set $q (f64.add (local.get $c1) (f64.copysign (local.get $disc) (local.get $c1))))
    (local.set $u0x (f64.neg (local.get $q)))
    (local.set $u0y (f64.mul (f64.const 2) (local.get $c0)))
    (local.set $u1x (f64.mul (f64.const 2) (local.get $c2)))
    (local.set $u1y (f64.neg (local.get $q)))
    (local.set $l (f64.sqrt (f64.add (f64.mul (local.get $u0x) (local.get $u0x)) (f64.mul (local.get $u0y) (local.get $u0y)))))
    (local.set $u0x (f64.div (local.get $u0x) (local.get $l)))
    (local.set $u0y (f64.div (local.get $u0y) (local.get $l)))
    (local.set $l (f64.sqrt (f64.add (f64.mul (local.get $u1x) (local.get $u1x)) (f64.mul (local.get $u1y) (local.get $u1y)))))
    (local.set $u1x (f64.div (local.get $u1x) (local.get $l)))
    (local.set $u1y (f64.div (local.get $u1y) (local.get $l)))
    (if (f64.le (f64.abs (f64.sub (f64.mul (local.get $u0x) (local.get $u1y)) (f64.mul (local.get $u0y) (local.get $u1x)))) (f64.const 0.22))
      (then (return)))
    ;; polarity of axis 0: sign of brightness in the sector swept CCW from the axis
    (local.set $p0 (f64.add
      (f64.mul (local.get $c1) (f64.sub (f64.mul (local.get $u0x) (local.get $u0x)) (f64.mul (local.get $u0y) (local.get $u0y))))
      (f64.mul (f64.mul (f64.const 2) (f64.sub (local.get $c2) (local.get $c0))) (f64.mul (local.get $u0x) (local.get $u0y)))))
    (local.set $rec (i32.add (i32.const {{SADDLES}}) (i32.mul (local.get $n) (i32.const {{SAD_SIZE}}))))
    (f32.store (local.get $rec) (f32.demote_f64 (f64.add (f64.convert_i32_s (local.get $x)) (local.get $ox))))
    (f32.store offset=4 (local.get $rec) (f32.demote_f64 (f64.add (f64.convert_i32_s (local.get $y)) (local.get $oy))))
    ;; slot 0 = polarity -1 axis, slot 1 = polarity +1 axis
    (if (f64.lt (local.get $p0) (f64.const 0))
      (then
        (f32.store offset=8 (local.get $rec) (f32.demote_f64 (local.get $u0x)))
        (f32.store offset=12 (local.get $rec) (f32.demote_f64 (local.get $u0y)))
        (f32.store offset=16 (local.get $rec) (f32.demote_f64 (local.get $u1x)))
        (f32.store offset=20 (local.get $rec) (f32.demote_f64 (local.get $u1y))))
      (else
        (f32.store offset=8 (local.get $rec) (f32.demote_f64 (local.get $u1x)))
        (f32.store offset=12 (local.get $rec) (f32.demote_f64 (local.get $u1y)))
        (f32.store offset=16 (local.get $rec) (f32.demote_f64 (local.get $u0x)))
        (f32.store offset=20 (local.get $rec) (f32.demote_f64 (local.get $u0y)))))
    (f32.store offset=24 (local.get $rec) (f32.demote_f64 (local.get $c0)))
    (f32.store offset=28 (local.get $rec) (f32.demote_f64 (local.get $c1)))
    (f32.store offset=32 (local.get $rec) (f32.demote_f64 (local.get $c2)))
    (f32.store offset=36 (local.get $rec) (f32.mul (f32.convert_i32_s (local.get $sr)) (f32.const 0.5)))
    (f32.store offset=40 (local.get $rec) (f32.convert_i32_s (local.get $v)))
    (i32.store offset=44 (local.get $rec) (i32.const 0))
    (global.set $nSad (i32.add (local.get $n) (i32.const 1))))

  (func $iabs (param $a i32) (result i32)
    (select (i32.sub (i32.const 0) (local.get $a)) (local.get $a) (i32.lt_s (local.get $a) (i32.const 0))))

  ;; Scan the response 8 pixels at a time; a whole group with nothing above the threshold costs one branch.
  (func $find_saddles (export "find_saddles") (param $w i32) (param $h i32) (result i32)
    (local $r i32) (local $dg i32) (local $b i32) (local $nms i32) (local $thr i32) (local $y i32) (local $x0 i32) (local $k i32) (local $x i32)
    (local $maxAsym f64) (local $t v128) (local $xe i32) (local $i i32) (local $rec i32)
    (local.set $r (call $pI (i32.const 52)))
    (local.set $dg (i32.shr_u (i32.add (i32.mul (local.get $r) (i32.const 181)) (i32.const 128)) (i32.const 8)))
    (if (i32.lt_s (local.get $dg) (i32.const 1)) (then (local.set $dg (i32.const 1))))
    (local.set $nms (call $pI (i32.const 24)))
    (local.set $thr (call $pI (i32.const 20)))
    (local.set $maxAsym (call $pF (i32.const 28)))
    (local.set $b (select (local.get $r) (i32.const 3) (i32.gt_s (local.get $r) (i32.const 3))))
    (if (i32.gt_s (i32.add (local.get $nms) (i32.const 1)) (local.get $b)) (then (local.set $b (i32.add (local.get $nms) (i32.const 1)))))
    (local.set $t (i16x8.splat (local.get $thr)))
    (global.set $nSad (i32.const 0))
    (local.set $y (local.get $b))
    (loop $rows
      (local.set $x0 (local.get $b))
      (local.set $xe (i32.sub (local.get $w) (local.get $b)))
      (block $rowdone
        (loop $cols
          (br_if $rowdone (i32.ge_s (local.get $x0) (local.get $xe)))
          (if (v128.any_true (i16x8.gt_s
                (v128.load offset={{OFF_RESP}} align=1 (i32.shl (i32.add (i32.mul (local.get $y) (local.get $w)) (local.get $x0)) (i32.const 1)))
                (local.get $t)))
            (then
              (local.set $k (i32.const 0))
              (loop $lane
                (local.set $x (i32.add (local.get $x0) (local.get $k)))
                (if (i32.and (i32.lt_s (local.get $x) (local.get $xe))
                      (i32.gt_s (call $rp (local.get $x) (local.get $y) (local.get $w)) (local.get $thr)))
                  (then (call $try_saddle (local.get $x) (local.get $y) (local.get $w) (local.get $r) (local.get $dg) (local.get $nms) (local.get $maxAsym))))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br_if $lane (i32.lt_s (local.get $k) (i32.const 8))))))
          (local.set $x0 (i32.add (local.get $x0) (i32.const 8)))
          (br $cols)))
      (local.set $y (i32.add (local.get $y) (i32.const 1)))
      (br_if $rows (i32.lt_s (local.get $y) (i32.sub (local.get $h) (local.get $b)))))
    ;; debug copy of saddle centres
    (if (i32.and (call $pI (i32.const 48)) (i32.const 1))
      (then
        (loop $dbg
          (local.set $rec (i32.add (i32.const {{SADDLES}}) (i32.mul (local.get $i) (i32.const {{SAD_SIZE}}))))
          (f32.store offset={{OFF_DEBUG_SADDLES}} (i32.shl (local.get $i) (i32.const 3)) (f32.load (local.get $rec)))
          (f32.store offset={{OFF_DEBUG_SADDLES}} (i32.add (i32.shl (local.get $i) (i32.const 3)) (i32.const 4)) (f32.load offset=4 (local.get $rec)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $dbg (i32.lt_s (local.get $i) (global.get $nSad))))))
    (global.get $nSad))
