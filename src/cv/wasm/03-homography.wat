;; ---------------------------------------------------------------------------
;; 03-homography.wat: f64 3x3 helpers, one 8x8 Gaussian solver shared by
;;   - Hartley-normalised linear homography fit (h33 = 1)
;;   - Huber-weighted Gauss-Newton refinement of the 8 parameters on reprojection error
;; H is f64[9] row-major and maps marker cells -> image pixels.
;; ---------------------------------------------------------------------------

  (global $hu (mut f64) (f64.const 0))
  (global $hv (mut f64) (f64.const 0))
  (global $j00 (mut f64) (f64.const 0))
  (global $j01 (mut f64) (f64.const 0))
  (global $j10 (mut f64) (f64.const 0))
  (global $j11 (mut f64) (f64.const 0))
  (global $lastRms (mut f64) (f64.const 0))

  (func $hld (param $H i32) (param $k i32) (result f64)
    (f64.load (i32.add (local.get $H) (i32.shl (local.get $k) (i32.const 3)))))

  (func $apply_h (param $H i32) (param $x f64) (param $y f64) (result f64 f64)
    (local $w f64)
    (local.set $w (f64.add (f64.add (f64.mul (f64.load offset=48 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=56 (local.get $H)) (local.get $y))) (f64.load offset=64 (local.get $H))))
    (f64.div (f64.add (f64.add (f64.mul (f64.load (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=8 (local.get $H)) (local.get $y))) (f64.load offset=16 (local.get $H))) (local.get $w))
    (f64.div (f64.add (f64.add (f64.mul (f64.load offset=24 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=32 (local.get $H)) (local.get $y))) (f64.load offset=40 (local.get $H))) (local.get $w)))

  ;; image point + Jacobian of the marker->image map: (j00, j01) = image of the marker x axis, (j10, j11) = of the y axis
  (func $jac (param $H i32) (param $x f64) (param $y f64)
    (local $w f64) (local $u f64) (local $v f64)
    (local.set $w (f64.add (f64.add (f64.mul (f64.load offset=48 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=56 (local.get $H)) (local.get $y))) (f64.load offset=64 (local.get $H))))
    (local.set $u (f64.div (f64.add (f64.add (f64.mul (f64.load (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=8 (local.get $H)) (local.get $y))) (f64.load offset=16 (local.get $H))) (local.get $w)))
    (local.set $v (f64.div (f64.add (f64.add (f64.mul (f64.load offset=24 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=32 (local.get $H)) (local.get $y))) (f64.load offset=40 (local.get $H))) (local.get $w)))
    (global.set $hu (local.get $u))
    (global.set $hv (local.get $v))
    (global.set $j00 (f64.div (f64.sub (f64.load (local.get $H)) (f64.mul (local.get $u) (f64.load offset=48 (local.get $H)))) (local.get $w)))
    (global.set $j01 (f64.div (f64.sub (f64.load offset=24 (local.get $H)) (f64.mul (local.get $v) (f64.load offset=48 (local.get $H)))) (local.get $w)))
    (global.set $j10 (f64.div (f64.sub (f64.load offset=8 (local.get $H)) (f64.mul (local.get $u) (f64.load offset=56 (local.get $H)))) (local.get $w)))
    (global.set $j11 (f64.div (f64.sub (f64.load offset=32 (local.get $H)) (f64.mul (local.get $v) (f64.load offset=56 (local.get $H)))) (local.get $w))))

  ;; out = a * b (aliasing allowed)
  (func $mat3_mul (param $a i32) (param $b i32) (param $out i32)
    (local $i i32) (local $j i32) (local $k i32) (local $s f64)
    (loop $li
      (local.set $j (i32.const 0))
      (loop $lj
        (local.set $s (f64.const 0))
        (local.set $k (i32.const 0))
        (loop $lk
          (local.set $s (f64.add (local.get $s)
            (f64.mul (call $hld (local.get $a) (i32.add (i32.mul (local.get $i) (i32.const 3)) (local.get $k)))
                     (call $hld (local.get $b) (i32.add (i32.mul (local.get $k) (i32.const 3)) (local.get $j))))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br_if $lk (i32.lt_s (local.get $k) (i32.const 3))))
        (f64.store offset={{S_M3}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 3)) (local.get $j)) (i32.const 3)) (local.get $s))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br_if $lj (i32.lt_s (local.get $j) (i32.const 3))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $li (i32.lt_s (local.get $i) (i32.const 3))))
    (memory.copy (local.get $out) (i32.const {{S_M3}}) (i32.const 72)))

  ;; out = inverse(a); returns the determinant (0 = singular, out untouched). Aliasing allowed.
  (func $mat3_inv (param $a i32) (param $out i32) (result f64)
    (local $a0 f64) (local $a1 f64) (local $a2 f64) (local $a3 f64) (local $a4 f64) (local $a5 f64) (local $a6 f64) (local $a7 f64) (local $a8 f64) (local $det f64) (local $id f64)
    (local.set $a0 (f64.load (local.get $a))) (local.set $a1 (f64.load offset=8 (local.get $a))) (local.set $a2 (f64.load offset=16 (local.get $a)))
    (local.set $a3 (f64.load offset=24 (local.get $a))) (local.set $a4 (f64.load offset=32 (local.get $a))) (local.set $a5 (f64.load offset=40 (local.get $a)))
    (local.set $a6 (f64.load offset=48 (local.get $a))) (local.set $a7 (f64.load offset=56 (local.get $a))) (local.set $a8 (f64.load offset=64 (local.get $a)))
    (local.set $det (f64.add (f64.add
      (f64.mul (local.get $a0) (f64.sub (f64.mul (local.get $a4) (local.get $a8)) (f64.mul (local.get $a5) (local.get $a7))))
      (f64.mul (local.get $a1) (f64.sub (f64.mul (local.get $a5) (local.get $a6)) (f64.mul (local.get $a3) (local.get $a8)))))
      (f64.mul (local.get $a2) (f64.sub (f64.mul (local.get $a3) (local.get $a7)) (f64.mul (local.get $a4) (local.get $a6))))))
    (if (f64.lt (f64.abs (local.get $det)) (f64.const 1e-300)) (then (return (f64.const 0))))
    (local.set $id (f64.div (f64.const 1) (local.get $det)))
    (f64.store (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a4) (local.get $a8)) (f64.mul (local.get $a5) (local.get $a7))) (local.get $id)))
    (f64.store offset=8 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a2) (local.get $a7)) (f64.mul (local.get $a1) (local.get $a8))) (local.get $id)))
    (f64.store offset=16 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a1) (local.get $a5)) (f64.mul (local.get $a2) (local.get $a4))) (local.get $id)))
    (f64.store offset=24 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a5) (local.get $a6)) (f64.mul (local.get $a3) (local.get $a8))) (local.get $id)))
    (f64.store offset=32 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a0) (local.get $a8)) (f64.mul (local.get $a2) (local.get $a6))) (local.get $id)))
    (f64.store offset=40 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a2) (local.get $a3)) (f64.mul (local.get $a0) (local.get $a5))) (local.get $id)))
    (f64.store offset=48 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a3) (local.get $a7)) (f64.mul (local.get $a4) (local.get $a6))) (local.get $id)))
    (f64.store offset=56 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a1) (local.get $a6)) (f64.mul (local.get $a0) (local.get $a7))) (local.get $id)))
    (f64.store offset=64 (local.get $out) (f64.mul (f64.sub (f64.mul (local.get $a0) (local.get $a4)) (f64.mul (local.get $a1) (local.get $a3))) (local.get $id)))
    (local.get $det))

  ;; Solve the 8x8 system stored augmented (8 rows x 9 cols, f64) at S_A; solution -> S_X[0..7]. 1 = ok.
  (func $solve8 (result i32)
    (local $c i32) (local $r i32) (local $k i32) (local $piv i32) (local $best f64) (local $v f64) (local $f f64) (local $t f64)
    (loop $col
      (local.set $piv (local.get $c))
      (local.set $best (f64.abs (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $c) (i32.const 9)) (local.get $c)) (i32.const 3)))))
      (local.set $r (i32.add (local.get $c) (i32.const 1)))
      (loop $find
        (if (i32.lt_s (local.get $r) (i32.const 8))
          (then
            (local.set $v (f64.abs (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $c)) (i32.const 3)))))
            (if (f64.gt (local.get $v) (local.get $best)) (then (local.set $best (local.get $v)) (local.set $piv (local.get $r))))
            (local.set $r (i32.add (local.get $r) (i32.const 1)))
            (br $find))))
      (if (f64.lt (local.get $best) (f64.const 1e-14)) (then (return (i32.const 0))))
      (if (i32.ne (local.get $piv) (local.get $c))
        (then
          (local.set $k (i32.const 0))
          (loop $swap
            (local.set $t (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $c) (i32.const 9)) (local.get $k)) (i32.const 3))))
            (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $c) (i32.const 9)) (local.get $k)) (i32.const 3))
              (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $piv) (i32.const 9)) (local.get $k)) (i32.const 3))))
            (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $piv) (i32.const 9)) (local.get $k)) (i32.const 3)) (local.get $t))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br_if $swap (i32.lt_s (local.get $k) (i32.const 9))))))
      (local.set $r (i32.add (local.get $c) (i32.const 1)))
      (loop $elim
        (if (i32.lt_s (local.get $r) (i32.const 8))
          (then
            (local.set $f (f64.div
              (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $c)) (i32.const 3)))
              (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $c) (i32.const 9)) (local.get $c)) (i32.const 3)))))
            (local.set $k (local.get $c))
            (loop $row
              (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $k)) (i32.const 3))
                (f64.sub
                  (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $k)) (i32.const 3)))
                  (f64.mul (local.get $f) (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $c) (i32.const 9)) (local.get $k)) (i32.const 3))))))
              (local.set $k (i32.add (local.get $k) (i32.const 1)))
              (br_if $row (i32.lt_s (local.get $k) (i32.const 9))))
            (local.set $r (i32.add (local.get $r) (i32.const 1)))
            (br $elim))))
      (local.set $c (i32.add (local.get $c) (i32.const 1)))
      (br_if $col (i32.lt_s (local.get $c) (i32.const 8))))
    ;; back substitution
    (local.set $r (i32.const 7))
    (loop $back
      (local.set $v (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (i32.const 8)) (i32.const 3))))
      (local.set $k (i32.add (local.get $r) (i32.const 1)))
      (loop $sub
        (if (i32.lt_s (local.get $k) (i32.const 8))
          (then
            (local.set $v (f64.sub (local.get $v)
              (f64.mul (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $k)) (i32.const 3)))
                       (f64.load offset={{S_X}} (i32.shl (local.get $k) (i32.const 3))))))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br $sub))))
      (f64.store offset={{S_X}} (i32.shl (local.get $r) (i32.const 3))
        (f64.div (local.get $v) (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $r) (i32.const 9)) (local.get $r)) (i32.const 3)))))
      (local.set $r (i32.sub (local.get $r) (i32.const 1)))
      (br_if $back (i32.ge_s (local.get $r) (i32.const 0))))
    (i32.const 1))


  ;; Jacobi-scaled solve: D A D y = D b, x = D y with D = diag(1/sqrt(A_ii)); tames the huge column-scale spread of homography parameters.
  (func $solve8s (result i32)
    (local $i i32) (local $j i32) (local $d f64)
    (loop $sc
      (local.set $d (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (local.get $i)) (i32.const 3))))
      (f64.store offset={{S_SC}} (i32.shl (local.get $i) (i32.const 3))
        (select (f64.div (f64.const 1) (f64.sqrt (local.get $d))) (f64.const 1) (f64.gt (local.get $d) (f64.const 1e-300))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $sc (i32.lt_s (local.get $i) (i32.const 8))))
    (local.set $i (i32.const 0))
    (loop $ri
      (local.set $j (i32.const 0))
      (loop $cj
        (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (local.get $j)) (i32.const 3))
          (f64.mul (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (local.get $j)) (i32.const 3)))
                   (f64.mul (f64.load offset={{S_SC}} (i32.shl (local.get $i) (i32.const 3))) (f64.load offset={{S_SC}} (i32.shl (local.get $j) (i32.const 3))))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br_if $cj (i32.lt_s (local.get $j) (i32.const 8))))
      (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (i32.const 8)) (i32.const 3))
        (f64.mul (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (i32.const 8)) (i32.const 3)))
                 (f64.load offset={{S_SC}} (i32.shl (local.get $i) (i32.const 3)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $ri (i32.lt_s (local.get $i) (i32.const 8))))
    (if (i32.eqz (call $solve8)) (then (return (i32.const 0))))
    (local.set $i (i32.const 0))
    (loop $un
      (f64.store offset={{S_X}} (i32.shl (local.get $i) (i32.const 3))
        (f64.mul (f64.load offset={{S_X}} (i32.shl (local.get $i) (i32.const 3))) (f64.load offset={{S_SC}} (i32.shl (local.get $i) (i32.const 3)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $un (i32.lt_s (local.get $i) (i32.const 8))))
    (i32.const 1))

  ;; accumulate weight * (r r^T | r * b) into the augmented normal matrix; r = 8 f64 at S_R
  (func $acc8 (param $wt f64) (param $b f64)
    (local $i i32) (local $j i32) (local $ri f64)
    (loop $li
      (local.set $ri (f64.mul (local.get $wt) (f64.load offset={{S_R}} (i32.shl (local.get $i) (i32.const 3)))))
      (if (f64.ne (local.get $ri) (f64.const 0))
        (then
          (local.set $j (i32.const 0))
          (loop $lj
            (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (local.get $j)) (i32.const 3))
              (f64.add (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (local.get $j)) (i32.const 3)))
                       (f64.mul (local.get $ri) (f64.load offset={{S_R}} (i32.shl (local.get $j) (i32.const 3))))))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br_if $lj (i32.lt_s (local.get $j) (i32.const 8))))
          (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (i32.const 8)) (i32.const 3))
            (f64.add (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $i) (i32.const 9)) (i32.const 8)) (i32.const 3)))
                     (f64.mul (local.get $ri) (local.get $b))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $li (i32.lt_s (local.get $i) (i32.const 8)))))

  ;; Hartley-normalised linear fit of dst ~ H src (h33 = 1 after normalisation). src/dst = f64 (x, y) * n. 1 = ok.
  (func $fit_h (param $src i32) (param $dst i32) (param $n i32) (param $out i32) (param $pRidge f64) (result i32)
    (local $k i32) (local $sx f64) (local $sy f64) (local $dx f64) (local $dy f64) (local $ds f64) (local $dd f64)
    (local $x f64) (local $y f64) (local $u f64) (local $v f64) (local $nf f64) (local $s2 f64)
    (if (i32.lt_s (local.get $n) (i32.const 4)) (then (return (i32.const 0))))
    (local.set $nf (f64.convert_i32_s (local.get $n)))
    (loop $mean
      (local.set $sx (f64.add (local.get $sx) (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $sy (f64.add (local.get $sy) (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $dx (f64.add (local.get $dx) (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $dy (f64.add (local.get $dy) (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $mean (i32.lt_s (local.get $k) (local.get $n))))
    (local.set $sx (f64.div (local.get $sx) (local.get $nf))) (local.set $sy (f64.div (local.get $sy) (local.get $nf)))
    (local.set $dx (f64.div (local.get $dx) (local.get $nf))) (local.set $dy (f64.div (local.get $dy) (local.get $nf)))
    (local.set $k (i32.const 0))
    (loop $dist
      (local.set $ds (f64.add (local.get $ds) (f64.sqrt (f64.add
        (f64.mul (f64.sub (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sx)) (f64.sub (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sx)))
        (f64.mul (f64.sub (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sy)) (f64.sub (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sy)))))))
      (local.set $dd (f64.add (local.get $dd) (f64.sqrt (f64.add
        (f64.mul (f64.sub (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dx)) (f64.sub (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dx)))
        (f64.mul (f64.sub (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dy)) (f64.sub (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dy)))))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $dist (i32.lt_s (local.get $k) (local.get $n))))
    (local.set $ds (f64.div (local.get $ds) (local.get $nf)))
    (local.set $dd (f64.div (local.get $dd) (local.get $nf)))
    (if (i32.or (f64.lt (local.get $ds) (f64.const 1e-9)) (f64.lt (local.get $dd) (f64.const 1e-9))) (then (return (i32.const 0))))
    (local.set $ds (f64.div (f64.const 1.4142135623730951) (local.get $ds)))   ;; scale src
    (local.set $dd (f64.div (f64.const 1.4142135623730951) (local.get $dd)))   ;; scale dst
    (memory.fill (i32.const {{S_A}}) (i32.const 0) (i32.const 576))
    (memory.fill (i32.const {{S_R}}) (i32.const 0) (i32.const 64))
    (local.set $k (i32.const 0))
    (loop $acc
      (local.set $x (f64.mul (f64.sub (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sx)) (local.get $ds)))
      (local.set $y (f64.mul (f64.sub (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))) (local.get $sy)) (local.get $ds)))
      (local.set $u (f64.mul (f64.sub (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dx)) (local.get $dd)))
      (local.set $v (f64.mul (f64.sub (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4)))) (local.get $dy)) (local.get $dd)))
      ;; row for u: [x y 1 0 0 0 -u x -u y] = u
      (f64.store offset={{S_R}} (i32.const 0) (local.get $x))
      (f64.store offset={{S_R}} (i32.const 8) (local.get $y))
      (f64.store offset={{S_R}} (i32.const 16) (f64.const 1))
      (f64.store offset={{S_R}} (i32.const 24) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 32) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 40) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 48) (f64.neg (f64.mul (local.get $u) (local.get $x))))
      (f64.store offset={{S_R}} (i32.const 56) (f64.neg (f64.mul (local.get $u) (local.get $y))))
      (call $acc8 (f64.const 1) (local.get $u))
      ;; row for v: [0 0 0 x y 1 -v x -v y] = v
      (f64.store offset={{S_R}} (i32.const 0) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 8) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 16) (f64.const 0))
      (f64.store offset={{S_R}} (i32.const 24) (local.get $x))
      (f64.store offset={{S_R}} (i32.const 32) (local.get $y))
      (f64.store offset={{S_R}} (i32.const 40) (f64.const 1))
      (f64.store offset={{S_R}} (i32.const 48) (f64.neg (f64.mul (local.get $v) (local.get $x))))
      (f64.store offset={{S_R}} (i32.const 56) (f64.neg (f64.mul (local.get $v) (local.get $y))))
      (call $acc8 (f64.const 1) (local.get $v))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $acc (i32.lt_s (local.get $k) (local.get $n))))
    ;; tiny ridge for conditioning
    (local.set $k (i32.const 0))
    (loop $ridge
      (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $k) (i32.const 9)) (local.get $k)) (i32.const 3))
        (f64.add (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $k) (i32.const 9)) (local.get $k)) (i32.const 3))) (f64.const 1e-9)))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $ridge (i32.lt_s (local.get $k) (i32.const 8))))
    ;; Tikhonov on the perspective terms (normalised h6, h7): pulls poorly constrained fits toward affine
    (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (i32.const 6) (i32.const 9)) (i32.const 6)) (i32.const 3))
      (f64.add (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (i32.const 6) (i32.const 9)) (i32.const 6)) (i32.const 3))) (local.get $pRidge)))
    (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (i32.const 7) (i32.const 9)) (i32.const 7)) (i32.const 3))
      (f64.add (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (i32.const 7) (i32.const 9)) (i32.const 7)) (i32.const 3))) (local.get $pRidge)))
    (if (i32.eqz (call $solve8s)) (then (return (i32.const 0))))
    ;; Hn -> S_H1; Ts -> S_H2; Td^-1 -> S_H3; H = Td^-1 * Hn * Ts
    (memory.copy (i32.const {{S_H1}}) (i32.const {{S_X}}) (i32.const 64))
    (f64.store offset={{S_H1}} (i32.const 64) (f64.const 1))
    (f64.store offset={{S_H2}} (i32.const 0) (local.get $ds))
    (f64.store offset={{S_H2}} (i32.const 8) (f64.const 0))
    (f64.store offset={{S_H2}} (i32.const 16) (f64.neg (f64.mul (local.get $ds) (local.get $sx))))
    (f64.store offset={{S_H2}} (i32.const 24) (f64.const 0))
    (f64.store offset={{S_H2}} (i32.const 32) (local.get $ds))
    (f64.store offset={{S_H2}} (i32.const 40) (f64.neg (f64.mul (local.get $ds) (local.get $sy))))
    (f64.store offset={{S_H2}} (i32.const 48) (f64.const 0))
    (f64.store offset={{S_H2}} (i32.const 56) (f64.const 0))
    (f64.store offset={{S_H2}} (i32.const 64) (f64.const 1))
    (f64.store offset={{S_H3}} (i32.const 0) (f64.div (f64.const 1) (local.get $dd)))
    (f64.store offset={{S_H3}} (i32.const 8) (f64.const 0))
    (f64.store offset={{S_H3}} (i32.const 16) (local.get $dx))
    (f64.store offset={{S_H3}} (i32.const 24) (f64.const 0))
    (f64.store offset={{S_H3}} (i32.const 32) (f64.div (f64.const 1) (local.get $dd)))
    (f64.store offset={{S_H3}} (i32.const 40) (local.get $dy))
    (f64.store offset={{S_H3}} (i32.const 48) (f64.const 0))
    (f64.store offset={{S_H3}} (i32.const 56) (f64.const 0))
    (f64.store offset={{S_H3}} (i32.const 64) (f64.const 1))
    (call $mat3_mul (i32.const {{S_H1}}) (i32.const {{S_H2}}) (i32.const {{S_H1}}))
    (call $mat3_mul (i32.const {{S_H3}}) (i32.const {{S_H1}}) (local.get $out))
    (local.set $s2 (f64.load offset=64 (local.get $out)))
    (if (f64.lt (f64.abs (local.get $s2)) (f64.const 1e-12)) (then (return (i32.const 0))))
    (local.set $k (i32.const 0))
    (loop $nrm
      (f64.store (i32.add (local.get $out) (i32.shl (local.get $k) (i32.const 3)))
        (f64.div (f64.load (i32.add (local.get $out) (i32.shl (local.get $k) (i32.const 3)))) (local.get $s2)))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $nrm (i32.lt_s (local.get $k) (i32.const 9))))
    (i32.const 1))

  ;; Huber-weighted Gauss-Newton on the reprojection error (delta = 1.5 px). Updates H in place; sets $lastRms.
  (func $refine_h (param $src i32) (param $dst i32) (param $n i32) (param $H i32) (param $iters i32) (result i32)
    (local $it i32) (local $k i32) (local $x f64) (local $y f64) (local $X f64) (local $Y f64) (local $W f64) (local $iw f64) (local $u f64) (local $v f64)
    (local $ru f64) (local $rv f64) (local $r f64) (local $wt f64) (local $s f64) (local $e2 f64) (local $h8 f64)
    ;; normalise h33 = 1
    (local.set $h8 (f64.load offset=64 (local.get $H)))
    (if (f64.lt (f64.abs (local.get $h8)) (f64.const 1e-12)) (then (return (i32.const 0))))
    (local.set $k (i32.const 0))
    (loop $n0
      (f64.store (i32.add (local.get $H) (i32.shl (local.get $k) (i32.const 3))) (f64.div (f64.load (i32.add (local.get $H) (i32.shl (local.get $k) (i32.const 3)))) (local.get $h8)))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $n0 (i32.lt_s (local.get $k) (i32.const 9))))
    (loop $iter
      (memory.fill (i32.const {{S_A}}) (i32.const 0) (i32.const 576))
      (local.set $k (i32.const 0))
      (loop $pt
        (local.set $x (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))))
        (local.set $y (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))))
        (local.set $W (f64.add (f64.add (f64.mul (f64.load offset=48 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=56 (local.get $H)) (local.get $y))) (f64.const 1)))
        (if (f64.lt (f64.abs (local.get $W)) (f64.const 1e-9)) (then (return (i32.const 0))))
        (local.set $iw (f64.div (f64.const 1) (local.get $W)))
        (local.set $u (f64.mul (f64.add (f64.add (f64.mul (f64.load (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=8 (local.get $H)) (local.get $y))) (f64.load offset=16 (local.get $H))) (local.get $iw)))
        (local.set $v (f64.mul (f64.add (f64.add (f64.mul (f64.load offset=24 (local.get $H)) (local.get $x)) (f64.mul (f64.load offset=32 (local.get $H)) (local.get $y))) (f64.load offset=40 (local.get $H))) (local.get $iw)))
        (local.set $ru (f64.sub (local.get $u) (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
        (local.set $rv (f64.sub (local.get $v) (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
        (local.set $r (f64.sqrt (f64.add (f64.mul (local.get $ru) (local.get $ru)) (f64.mul (local.get $rv) (local.get $rv)))))
        (local.set $wt (select (f64.const 1) (f64.div (f64.const 1.5) (local.get $r)) (f64.le (local.get $r) (f64.const 1.5))))
        ;; u residual row
        (f64.store offset={{S_R}} (i32.const 0) (f64.mul (local.get $x) (local.get $iw)))
        (f64.store offset={{S_R}} (i32.const 8) (f64.mul (local.get $y) (local.get $iw)))
        (f64.store offset={{S_R}} (i32.const 16) (local.get $iw))
        (f64.store offset={{S_R}} (i32.const 24) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 32) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 40) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 48) (f64.neg (f64.mul (local.get $u) (f64.mul (local.get $x) (local.get $iw)))))
        (f64.store offset={{S_R}} (i32.const 56) (f64.neg (f64.mul (local.get $u) (f64.mul (local.get $y) (local.get $iw)))))
        (call $acc8 (local.get $wt) (f64.neg (local.get $ru)))
        ;; v residual row
        (f64.store offset={{S_R}} (i32.const 0) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 8) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 16) (f64.const 0))
        (f64.store offset={{S_R}} (i32.const 24) (f64.mul (local.get $x) (local.get $iw)))
        (f64.store offset={{S_R}} (i32.const 32) (f64.mul (local.get $y) (local.get $iw)))
        (f64.store offset={{S_R}} (i32.const 40) (local.get $iw))
        (f64.store offset={{S_R}} (i32.const 48) (f64.neg (f64.mul (local.get $v) (f64.mul (local.get $x) (local.get $iw)))))
        (f64.store offset={{S_R}} (i32.const 56) (f64.neg (f64.mul (local.get $v) (f64.mul (local.get $y) (local.get $iw)))))
        (call $acc8 (local.get $wt) (f64.neg (local.get $rv)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br_if $pt (i32.lt_s (local.get $k) (local.get $n))))
      ;; Levenberg damping
      (local.set $k (i32.const 0))
      (loop $damp
        (f64.store offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $k) (i32.const 9)) (local.get $k)) (i32.const 3))
          (f64.add (f64.mul (f64.load offset={{S_A}} (i32.shl (i32.add (i32.mul (local.get $k) (i32.const 9)) (local.get $k)) (i32.const 3))) (f64.const 1.0001)) (f64.const 1e-9)))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br_if $damp (i32.lt_s (local.get $k) (i32.const 8))))
      (if (i32.eqz (call $solve8s)) (then (return (i32.const 0))))
      (local.set $k (i32.const 0))
      (loop $upd
        (f64.store (i32.add (local.get $H) (i32.shl (local.get $k) (i32.const 3)))
          (f64.add (f64.load (i32.add (local.get $H) (i32.shl (local.get $k) (i32.const 3)))) (f64.load offset={{S_X}} (i32.shl (local.get $k) (i32.const 3)))))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br_if $upd (i32.lt_s (local.get $k) (i32.const 8))))
      (f64.store offset=64 (local.get $H) (f64.const 1))
      (local.set $it (i32.add (local.get $it) (i32.const 1)))
      (br_if $iter (i32.lt_s (local.get $it) (local.get $iters))))
    ;; final rms
    (local.set $k (i32.const 0))
    (loop $fin
      (local.set $x (f64.load (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))))
      (local.set $y (f64.load offset=8 (i32.add (local.get $src) (i32.shl (local.get $k) (i32.const 4)))))
      (call $apply_h (local.get $H) (local.get $x) (local.get $y))
      (local.set $v) (local.set $u)
      (local.set $ru (f64.sub (local.get $u) (f64.load (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $rv (f64.sub (local.get $v) (f64.load offset=8 (i32.add (local.get $dst) (i32.shl (local.get $k) (i32.const 4))))))
      (local.set $e2 (f64.add (local.get $e2) (f64.add (f64.mul (local.get $ru) (local.get $ru)) (f64.mul (local.get $rv) (local.get $rv)))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $fin (i32.lt_s (local.get $k) (local.get $n))))
    (global.set $lastRms (f64.sqrt (f64.div (local.get $e2) (f64.convert_i32_s (local.get $n)))))
    (i32.const 1))

  
  (export "refine_h" (func $refine_h))

