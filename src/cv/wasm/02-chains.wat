;; ---------------------------------------------------------------------------
;; 02-chains.wat: sparse stage.
;;   spatial hash -> alternating-polarity collinear links (with seam-contrast check) -> straight chains
;;   -> per-chain 1D projective ruler (integer cell index per saddle) = edge fragments
;; Saddle record: f32 x,y | axis0 (polarity -1) | axis1 (polarity +1) | c0 c1 c2 | contrast | score | i32 used
;; ---------------------------------------------------------------------------

  (global $imgW (mut i32) (i32.const 0))
  (global $imgH (mut i32) (i32.const 0))
  ;; ruler fit result
  (global $ra (mut f64) (f64.const 0))
  (global $rb (mut f64) (f64.const 0))
  (global $rc (mut f64) (f64.const 0))

  (func $sf (param $i i32) (param $off i32) (result f64)
    (f64.promote_f32 (f32.load offset={{SADDLES}} (i32.add (i32.mul (local.get $i) (i32.const {{SAD_SIZE}})) (local.get $off)))))
  (func $su (param $i i32) (result i32)
    (i32.load offset={{SADDLES}} (i32.add (i32.mul (local.get $i) (i32.const {{SAD_SIZE}})) (i32.const 44))))

  ;; ---- 16 px spatial hash ----
  (func $build_grid
    (local $gw i32) (local $gh i32) (local $i i32) (local $c i32) (local $cx i32) (local $cy i32)
    (local.set $gw (i32.shr_u (i32.add (global.get $imgW) (i32.const 15)) (i32.const 4)))
    (local.set $gh (i32.shr_u (i32.add (global.get $imgH) (i32.const 15)) (i32.const 4)))
    (global.set $gridW (local.get $gw))
    (memory.fill (i32.const {{GRID_HEAD}}) (i32.const 255) (i32.shl (i32.mul (local.get $gw) (local.get $gh)) (i32.const 2)))
    (loop $ins
      (if (i32.lt_s (local.get $i) (global.get $nSad))
        (then
          (local.set $cx (i32.shr_s (i32.trunc_f64_s (call $sf (local.get $i) (i32.const 0))) (i32.const 4)))
          (local.set $cy (i32.shr_s (i32.trunc_f64_s (call $sf (local.get $i) (i32.const 4))) (i32.const 4)))
          (local.set $cx (select (local.get $cx) (i32.const 0) (i32.gt_s (local.get $cx) (i32.const 0))))
          (local.set $cy (select (local.get $cy) (i32.const 0) (i32.gt_s (local.get $cy) (i32.const 0))))
          (if (i32.ge_s (local.get $cx) (local.get $gw)) (then (local.set $cx (i32.sub (local.get $gw) (i32.const 1)))))
          (if (i32.ge_s (local.get $cy) (local.get $gh)) (then (local.set $cy (i32.sub (local.get $gh) (i32.const 1)))))
          (local.set $c (i32.add (i32.mul (local.get $cy) (local.get $gw)) (local.get $cx)))
          (i32.store offset={{GRID_NEXT}} (i32.shl (local.get $i) (i32.const 2))
            (i32.load offset={{GRID_HEAD}} (i32.shl (local.get $c) (i32.const 2))))
          (i32.store offset={{GRID_HEAD}} (i32.shl (local.get $c) (i32.const 2)) (local.get $i))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $ins)))))

  ;; the seam between two junctions must show strong, same-signed contrast across the link (A vs B track)
  (func $seam_ok (param $i i32) (param $j i32) (param $d f64) (param $ux f64) (param $uy f64) (result i32)
    (local $dl f64) (local $nx f64) (local $ny f64) (local $thr f64) (local $t f64) (local $px f64) (local $py f64)
    (local $a f64) (local $b f64) (local $v f64) (local $sgn i32) (local $s i32) (local $k i32)
    (local.set $dl (f64.min (f64.max (f64.mul (f64.const 0.22) (local.get $d)) (f64.const 1)) (f64.const 8)))
    (local.set $nx (f64.mul (f64.neg (local.get $uy)) (local.get $dl)))
    (local.set $ny (f64.mul (local.get $ux) (local.get $dl)))
    (local.set $thr (f64.mul (f64.const 0.25) (f64.min (call $sf (local.get $i) (i32.const 36)) (call $sf (local.get $j) (i32.const 36)))))
    (loop $s3
      (local.set $t (f64.add (f64.const 0.3) (f64.mul (f64.const 0.2) (f64.convert_i32_s (local.get $k)))))
      (local.set $px (f64.add (call $sf (local.get $i) (i32.const 0)) (f64.mul (f64.sub (call $sf (local.get $j) (i32.const 0)) (call $sf (local.get $i) (i32.const 0))) (local.get $t))))
      (local.set $py (f64.add (call $sf (local.get $i) (i32.const 4)) (f64.mul (f64.sub (call $sf (local.get $j) (i32.const 4)) (call $sf (local.get $i) (i32.const 4))) (local.get $t))))
      (local.set $a (call $bilinear (i32.const {{OFF_SMOOTH}}) (global.get $imgW) (global.get $imgH) (f64.add (local.get $px) (local.get $nx)) (f64.add (local.get $py) (local.get $ny))))
      (local.set $b (call $bilinear (i32.const {{OFF_SMOOTH}}) (global.get $imgW) (global.get $imgH) (f64.sub (local.get $px) (local.get $nx)) (f64.sub (local.get $py) (local.get $ny))))
      (if (i32.or (f64.lt (local.get $a) (f64.const 0)) (f64.lt (local.get $b) (f64.const 0))) (then (return (i32.const 0))))
      (local.set $v (f64.sub (local.get $a) (local.get $b)))
      (if (i32.eqz (f64.gt (f64.abs (local.get $v)) (local.get $thr))) (then (return (i32.const 0))))
      (local.set $s (select (i32.const 1) (i32.const -1) (f64.gt (local.get $v) (f64.const 0))))
      (if (i32.and (i32.ne (local.get $sgn) (i32.const 0)) (i32.ne (local.get $s) (local.get $sgn))) (then (return (i32.const 0))))
      (local.set $sgn (local.get $s))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $s3 (i32.lt_s (local.get $k) (i32.const 3))))
    (i32.const 1))

  ;; nearest alternating-polarity neighbour along each saddle axis / direction, then keep mutual links as edges
  (func $link_saddles (export "link_saddles") (result i32)
    (local $i i32) (local $k i32) (local $sg i32) (local $best i32) (local $j i32) (local $t i32)
    (local $maxLink f64) (local $bd f64) (local $d2 f64) (local $d f64) (local $dxs f64) (local $dys f64) (local $ux f64) (local $uy f64)
    (local $xi f64) (local $yi f64) (local $c f64) (local $cr f64) (local $m i32)
    (local $cx0 i32) (local $cx1 i32) (local $cy0 i32) (local $cy1 i32) (local $gx i32) (local $gy i32) (local $gh i32) (local $n i32)
    (local $cosTol f64) (local $ci f64) (local $nE i32)
    (local.set $maxLink (call $pF (i32.const 32)))
    (local.set $cosTol (f64.const 0.9272))
    (local.set $gh (i32.shr_u (i32.add (global.get $imgH) (i32.const 15)) (i32.const 4)))
    (local.set $n (global.get $nSad))
    (memory.fill (i32.const {{LINKS}}) (i32.const 255) (i32.shl (local.get $n) (i32.const 4)))
    (local.set $i (i32.const 0))
    (loop $per
      (if (i32.lt_s (local.get $i) (local.get $n))
        (then
          (if (i32.eqz (call $su (local.get $i)))
            (then
              (local.set $xi (call $sf (local.get $i) (i32.const 0)))
              (local.set $yi (call $sf (local.get $i) (i32.const 4)))
              (local.set $ci (call $sf (local.get $i) (i32.const 36)))
              (local.set $cx0 (i32.shr_s (i32.trunc_f64_s (f64.max (f64.sub (local.get $xi) (local.get $maxLink)) (f64.const 0))) (i32.const 4)))
              (local.set $cx1 (i32.shr_s (i32.trunc_f64_s (f64.add (local.get $xi) (local.get $maxLink))) (i32.const 4)))
              (local.set $cy0 (i32.shr_s (i32.trunc_f64_s (f64.max (f64.sub (local.get $yi) (local.get $maxLink)) (f64.const 0))) (i32.const 4)))
              (local.set $cy1 (i32.shr_s (i32.trunc_f64_s (f64.add (local.get $yi) (local.get $maxLink))) (i32.const 4)))
              (if (i32.ge_s (local.get $cx1) (global.get $gridW)) (then (local.set $cx1 (i32.sub (global.get $gridW) (i32.const 1)))))
              (if (i32.ge_s (local.get $cy1) (local.get $gh)) (then (local.set $cy1 (i32.sub (local.get $gh) (i32.const 1)))))
              (local.set $k (i32.const 0))
              (loop $axis
                (local.set $sg (i32.const 0))
                (loop $sign
                  (local.set $dxs (call $sf (local.get $i) (i32.add (i32.const 8) (i32.shl (local.get $k) (i32.const 3)))))
                  (local.set $dys (call $sf (local.get $i) (i32.add (i32.const 12) (i32.shl (local.get $k) (i32.const 3)))))
                  (if (local.get $sg)
                    (then (local.set $dxs (f64.neg (local.get $dxs))) (local.set $dys (f64.neg (local.get $dys)))))
                  (local.set $best (i32.const -1))
                  (local.set $bd (f64.mul (local.get $maxLink) (local.get $maxLink)))
                  (local.set $gy (local.get $cy0))
                  (loop $cellY
                    (local.set $gx (local.get $cx0))
                    (loop $cellX
                      (local.set $j (i32.load offset={{GRID_HEAD}} (i32.shl (i32.add (i32.mul (local.get $gy) (global.get $gridW)) (local.get $gx)) (i32.const 2))))
                      (loop $chain
                        (if (i32.ge_s (local.get $j) (i32.const 0))
                          (then
                            (block $skip
                              (br_if $skip (i32.eq (local.get $j) (local.get $i)))
                              (br_if $skip (call $su (local.get $j)))
                              (local.set $ux (f64.sub (call $sf (local.get $j) (i32.const 0)) (local.get $xi)))
                              (local.set $uy (f64.sub (call $sf (local.get $j) (i32.const 4)) (local.get $yi)))
                              (local.set $d2 (f64.add (f64.mul (local.get $ux) (local.get $ux)) (f64.mul (local.get $uy) (local.get $uy))))
                              (br_if $skip (i32.or (f64.ge (local.get $d2) (local.get $bd)) (f64.lt (local.get $d2) (f64.const 4))))
                              (local.set $d (f64.sqrt (local.get $d2)))
                              (local.set $ux (f64.div (local.get $ux) (local.get $d)))
                              (local.set $uy (f64.div (local.get $uy) (local.get $d)))
                              (br_if $skip (f64.lt (f64.add (f64.mul (local.get $ux) (local.get $dxs)) (f64.mul (local.get $uy) (local.get $dys))) (local.get $cosTol)))
                              ;; neighbour must have its OTHER-polarity axis along the link
                              (local.set $m (i32.sub (i32.const 1) (local.get $k)))
                              (local.set $c (f64.abs (f64.add
                                (f64.mul (call $sf (local.get $j) (i32.add (i32.const 8) (i32.shl (local.get $m) (i32.const 3)))) (local.get $ux))
                                (f64.mul (call $sf (local.get $j) (i32.add (i32.const 12) (i32.shl (local.get $m) (i32.const 3)))) (local.get $uy)))))
                              (br_if $skip (f64.lt (local.get $c) (local.get $cosTol)))
                              (local.set $cr (f64.div (call $sf (local.get $j) (i32.const 36)) (local.get $ci)))
                              (br_if $skip (i32.or (f64.lt (local.get $cr) (f64.const 0.3)) (f64.gt (local.get $cr) (f64.const 3.3))))
                              (br_if $skip (i32.eqz (call $seam_ok (local.get $i) (local.get $j) (local.get $d) (local.get $ux) (local.get $uy))))
                              (local.set $best (local.get $j))
                              (local.set $bd (local.get $d2)))
                            (local.set $j (i32.load offset={{GRID_NEXT}} (i32.shl (local.get $j) (i32.const 2))))
                            (br $chain))))
                      (local.set $gx (i32.add (local.get $gx) (i32.const 1)))
                      (br_if $cellX (i32.le_s (local.get $gx) (local.get $cx1))))
                    (local.set $gy (i32.add (local.get $gy) (i32.const 1)))
                    (br_if $cellY (i32.le_s (local.get $gy) (local.get $cy1))))
                  (i32.store offset={{LINKS}}
                    (i32.shl (i32.add (i32.shl (local.get $i) (i32.const 2)) (i32.add (i32.shl (local.get $k) (i32.const 1)) (local.get $sg))) (i32.const 2))
                    (local.get $best))
                  (local.set $sg (i32.add (local.get $sg) (i32.const 1)))
                  (br_if $sign (i32.lt_s (local.get $sg) (i32.const 2))))
                (local.set $k (i32.add (local.get $k) (i32.const 1)))
                (br_if $axis (i32.lt_s (local.get $k) (i32.const 2))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $per))))
    ;; mutual links only
    (local.set $i (i32.const 0))
    (loop $mi
      (if (i32.lt_s (local.get $i) (local.get $n))
        (then
          (local.set $k (i32.const 0))
          (loop $ms
            (local.set $j (i32.load offset={{LINKS}} (i32.shl (i32.add (i32.shl (local.get $i) (i32.const 2)) (local.get $k)) (i32.const 2))))
            (if (i32.gt_s (local.get $j) (local.get $i))
              (then
                (local.set $t (i32.const 0))
                (loop $mt
                  (if (i32.eq (i32.load offset={{LINKS}} (i32.shl (i32.add (i32.shl (local.get $j) (i32.const 2)) (local.get $t)) (i32.const 2))) (local.get $i))
                    (then
                      (if (i32.lt_s (local.get $nE) (i32.const {{MAX_EDGES}}))
                        (then
                          (i32.store offset={{EDGES}} (i32.shl (local.get $nE) (i32.const 3)) (local.get $i))
                          (i32.store offset={{EDGES}} (i32.add (i32.shl (local.get $nE) (i32.const 3)) (i32.const 4)) (local.get $j))
                          (local.set $nE (i32.add (local.get $nE) (i32.const 1)))))
                      (local.set $t (i32.const 4))))
                  (local.set $t (i32.add (local.get $t) (i32.const 1)))
                  (br_if $mt (i32.lt_s (local.get $t) (i32.const 4))))))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br_if $ms (i32.lt_s (local.get $k) (i32.const 4))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $mi))))
    (global.set $nEdge (local.get $nE))
    (local.get $nE))

  ;; ---- 1D projective ruler u(n) = (a n + b) / (c n + 1) ----
  (func $rulerU (param $n f64) (result f64)
    (f64.div (f64.add (f64.mul (global.get $ra) (local.get $n)) (global.get $rb))
             (f64.add (f64.mul (global.get $rc) (local.get $n)) (f64.const 1))))
  (func $rulerN (param $u f64) (result f64)
    (f64.div (f64.sub (local.get $u) (global.get $rb))
             (f64.sub (global.get $ra) (f64.mul (global.get $rc) (local.get $u)))))
  (func $rulerStep (param $n f64) (result f64)
    (local $den f64)
    (local.set $den (f64.add (f64.mul (global.get $rc) (local.get $n)) (f64.const 1)))
    (f64.abs (f64.div (f64.sub (global.get $ra) (f64.mul (global.get $rb) (global.get $rc))) (f64.mul (local.get $den) (local.get $den)))))
  (func $finite (param $x f64) (result i32)
    (i32.and (f64.eq (local.get $x) (local.get $x)) (f64.lt (f64.abs (local.get $x)) (f64.const 1e9))))

  ;; least-squares ruler through (ns[k], us[k]); affine when fewer than 4 points. Returns 1 on success.
  (func $fit_ruler (param $m i32) (result i32)
    (local $k i32) (local $n f64) (local $u f64) (local $p2 f64)
    (local $s00 f64) (local $s01 f64) (local $s02 f64) (local $s11 f64) (local $s12 f64) (local $s22 f64)
    (local $r0 f64) (local $r1 f64) (local $r2 f64) (local $det f64) (local $d0 f64) (local $d1 f64) (local $d2 f64)
    (loop $acc
      (local.set $n (f64.convert_i32_s (i32.load offset={{S_NS}} (i32.shl (local.get $k) (i32.const 2)))))
      (local.set $u (f64.load offset={{S_US}} (i32.shl (local.get $k) (i32.const 3))))
      (local.set $p2 (f64.neg (f64.mul (local.get $n) (local.get $u))))
      (local.set $s00 (f64.add (local.get $s00) (f64.mul (local.get $n) (local.get $n))))
      (local.set $s01 (f64.add (local.get $s01) (local.get $n)))
      (local.set $s02 (f64.add (local.get $s02) (f64.mul (local.get $n) (local.get $p2))))
      (local.set $s11 (f64.add (local.get $s11) (f64.const 1)))
      (local.set $s12 (f64.add (local.get $s12) (local.get $p2)))
      (local.set $s22 (f64.add (local.get $s22) (f64.mul (local.get $p2) (local.get $p2))))
      (local.set $r0 (f64.add (local.get $r0) (f64.mul (local.get $n) (local.get $u))))
      (local.set $r1 (f64.add (local.get $r1) (local.get $u)))
      (local.set $r2 (f64.add (local.get $r2) (f64.mul (local.get $p2) (local.get $u))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $acc (i32.lt_s (local.get $k) (local.get $m))))
    (if (i32.lt_s (local.get $m) (i32.const 4))
      (then
        (local.set $det (f64.sub (f64.mul (local.get $s00) (local.get $s11)) (f64.mul (local.get $s01) (local.get $s01))))
        (if (f64.lt (f64.abs (local.get $det)) (f64.const 1e-9)) (then (return (i32.const 0))))
        (global.set $ra (f64.div (f64.sub (f64.mul (local.get $r0) (local.get $s11)) (f64.mul (local.get $r1) (local.get $s01))) (local.get $det)))
        (global.set $rb (f64.div (f64.sub (f64.mul (local.get $s00) (local.get $r1)) (f64.mul (local.get $s01) (local.get $r0))) (local.get $det)))
        (global.set $rc (f64.const 0))
        (return (i32.const 1))))
    ;; 3x3 symmetric system via Cramer's rule: [s00 s01 s02; s01 s11 s12; s02 s12 s22] x = [r0 r1 r2]
    (local.set $det
      (f64.add
        (f64.sub
          (f64.mul (local.get $s00) (f64.sub (f64.mul (local.get $s11) (local.get $s22)) (f64.mul (local.get $s12) (local.get $s12))))
          (f64.mul (local.get $s01) (f64.sub (f64.mul (local.get $s01) (local.get $s22)) (f64.mul (local.get $s12) (local.get $s02)))))
        (f64.mul (local.get $s02) (f64.sub (f64.mul (local.get $s01) (local.get $s12)) (f64.mul (local.get $s11) (local.get $s02))))))
    (if (f64.lt (f64.abs (local.get $det)) (f64.const 1e-12)) (then (return (i32.const 0))))
    (local.set $d0
      (f64.add
        (f64.sub
          (f64.mul (local.get $r0) (f64.sub (f64.mul (local.get $s11) (local.get $s22)) (f64.mul (local.get $s12) (local.get $s12))))
          (f64.mul (local.get $s01) (f64.sub (f64.mul (local.get $r1) (local.get $s22)) (f64.mul (local.get $s12) (local.get $r2)))))
        (f64.mul (local.get $s02) (f64.sub (f64.mul (local.get $r1) (local.get $s12)) (f64.mul (local.get $s11) (local.get $r2))))))
    (local.set $d1
      (f64.add
        (f64.sub
          (f64.mul (local.get $s00) (f64.sub (f64.mul (local.get $r1) (local.get $s22)) (f64.mul (local.get $s12) (local.get $r2))))
          (f64.mul (local.get $r0) (f64.sub (f64.mul (local.get $s01) (local.get $s22)) (f64.mul (local.get $s12) (local.get $s02)))))
        (f64.mul (local.get $s02) (f64.sub (f64.mul (local.get $s01) (local.get $r2)) (f64.mul (local.get $r1) (local.get $s02))))))
    (local.set $d2
      (f64.add
        (f64.sub
          (f64.mul (local.get $s00) (f64.sub (f64.mul (local.get $s11) (local.get $r2)) (f64.mul (local.get $r1) (local.get $s12))))
          (f64.mul (local.get $s01) (f64.sub (f64.mul (local.get $s01) (local.get $r2)) (f64.mul (local.get $r1) (local.get $s02)))))
        (f64.mul (local.get $r0) (f64.sub (f64.mul (local.get $s01) (local.get $s12)) (f64.mul (local.get $s11) (local.get $s02))))))
    (global.set $ra (f64.div (local.get $d0) (local.get $det)))
    (global.set $rb (f64.div (local.get $d1) (local.get $det)))
    (global.set $rc (f64.div (local.get $d2) (local.get $det)))
    (i32.const 1))

  (func $iround (param $x f64) (result i32) (i32.trunc_f64_s (f64.nearest (local.get $x))))
  (func $clampi (param $v i32) (param $lo i32) (param $hi i32) (result i32)
    (select (local.get $lo) (select (local.get $hi) (local.get $v) (i32.gt_s (local.get $v) (local.get $hi))) (i32.lt_s (local.get $v) (local.get $lo))))

  ;; Cell width that best explains a window of junction gaps (each 1..4 cells).
  (func $cell_from_gaps (param $start i32) (param $cnt i32) (result f64)
    (local $a i32) (local $b i32) (local $kk i32) (local $w f64) (local $r f64) (local $s f64) (local $mean f64) (local $best f64) (local $bs f64) (local $ki i32)
    (local.set $bs (f64.const 1e30))
    (local.set $a (i32.const 0))
    (loop $ga
      (local.set $kk (i32.const 1))
      (loop $kl
        (local.set $w (f64.div (f64.load offset={{S_GAPS}} (i32.shl (i32.add (local.get $start) (local.get $a)) (i32.const 3))) (f64.convert_i32_s (local.get $kk))))
        (local.set $s (f64.const 0))
        (local.set $mean (f64.const 0))
        (local.set $b (i32.const 0))
        (loop $gb
          (local.set $r (f64.div (f64.load offset={{S_GAPS}} (i32.shl (i32.add (local.get $start) (local.get $b)) (i32.const 3))) (local.get $w)))
          (local.set $mean (f64.add (local.get $mean) (local.get $r)))
          (local.set $ki (call $clampi (call $iround (local.get $r)) (i32.const 1) (i32.const 6)))
          (local.set $s (f64.add (local.get $s) (f64.abs (f64.sub (local.get $r) (f64.convert_i32_s (local.get $ki))))))
          (if (i32.or (f64.lt (local.get $r) (f64.const 0.6)) (f64.gt (local.get $r) (f64.const 6.4)))
            (then (local.set $s (f64.add (local.get $s) (f64.const 1)))))
          (local.set $b (i32.add (local.get $b) (i32.const 1)))
          (br_if $gb (i32.lt_s (local.get $b) (local.get $cnt))))
        (local.set $s (f64.add (local.get $s)
          (f64.mul (f64.const 0.1) (f64.abs (f64.sub (f64.div (local.get $mean) (f64.convert_i32_s (local.get $cnt))) (f64.const 2))))))
        (if (f64.lt (local.get $s) (local.get $bs))
          (then (local.set $bs (local.get $s)) (local.set $best (local.get $w))))
        (local.set $kk (i32.add (local.get $kk) (i32.const 1)))
        (br_if $kl (i32.le_s (local.get $kk) (i32.const 3))))
      (local.set $a (i32.add (local.get $a) (i32.const 1)))
      (br_if $ga (i32.lt_s (local.get $a) (local.get $cnt))))
    (local.get $best))

  ;; Fit a line + projective ruler to a chain of saddle indices at $ptr (length $m). Appends a fragment on success.
  (func $make_fragment (param $ptr i32) (param $m i32) (result i32)
    (local $k i32) (local $i i32) (local $mx f64) (local $my f64) (local $x f64) (local $y f64)
    (local $sxx f64) (local $sxy f64) (local $syy f64) (local $dx f64) (local $dy f64)
    (local $a f64) (local $c f64) (local $lam f64) (local $n1 f64) (local $n2 f64) (local $vx f64) (local $vy f64) (local $l f64)
    (local $u f64) (local $w f64) (local $lo i32) (local $hi i32) (local $step i32) (local $it i32) (local $n0 f64) (local $e f64) (local $e2 f64)
    (local $rec i32) (local $start i32) (local $g0 i32) (local $g1 i32) (local $nk i32) (local $nf f64) (local $cell f64) (local $dbg i32) (local $dbx f64) (local $dby f64)
    (local.set $mx (f64.const 0)) (local.set $my (f64.const 0))
    (loop $cen
      (local.set $i (i32.load (i32.add (local.get $ptr) (i32.shl (local.get $k) (i32.const 2)))))
      (local.set $mx (f64.add (local.get $mx) (call $sf (local.get $i) (i32.const 0))))
      (local.set $my (f64.add (local.get $my) (call $sf (local.get $i) (i32.const 4))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $cen (i32.lt_s (local.get $k) (local.get $m))))
    (local.set $mx (f64.div (local.get $mx) (f64.convert_i32_s (local.get $m))))
    (local.set $my (f64.div (local.get $my) (f64.convert_i32_s (local.get $m))))
    (local.set $k (i32.const 0))
    (loop $cov
      (local.set $i (i32.load (i32.add (local.get $ptr) (i32.shl (local.get $k) (i32.const 2)))))
      (local.set $x (f64.sub (call $sf (local.get $i) (i32.const 0)) (local.get $mx)))
      (local.set $y (f64.sub (call $sf (local.get $i) (i32.const 4)) (local.get $my)))
      (local.set $sxx (f64.add (local.get $sxx) (f64.mul (local.get $x) (local.get $x))))
      (local.set $sxy (f64.add (local.get $sxy) (f64.mul (local.get $x) (local.get $y))))
      (local.set $syy (f64.add (local.get $syy) (f64.mul (local.get $y) (local.get $y))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $cov (i32.lt_s (local.get $k) (local.get $m))))
    ;; principal axis of the 2x2 covariance, closed form (no trig)
    (local.set $a (local.get $sxx))
    (local.set $c (local.get $syy))
    (local.set $lam (f64.add (f64.mul (f64.add (local.get $a) (local.get $c)) (f64.const 0.5))
      (f64.sqrt (f64.add
        (f64.mul (f64.mul (f64.sub (local.get $a) (local.get $c)) (f64.const 0.5)) (f64.mul (f64.sub (local.get $a) (local.get $c)) (f64.const 0.5)))
        (f64.mul (local.get $sxy) (local.get $sxy))))))
    (local.set $n1 (f64.add (f64.mul (local.get $sxy) (local.get $sxy)) (f64.mul (f64.sub (local.get $lam) (local.get $a)) (f64.sub (local.get $lam) (local.get $a)))))
    (local.set $n2 (f64.add (f64.mul (local.get $sxy) (local.get $sxy)) (f64.mul (f64.sub (local.get $lam) (local.get $c)) (f64.sub (local.get $lam) (local.get $c)))))
    (if (f64.ge (local.get $n1) (local.get $n2))
      (then (local.set $vx (local.get $sxy)) (local.set $vy (f64.sub (local.get $lam) (local.get $a))) (local.set $l (f64.sqrt (local.get $n1))))
      (else (local.set $vx (f64.sub (local.get $lam) (local.get $c))) (local.set $vy (local.get $sxy)) (local.set $l (f64.sqrt (local.get $n2)))))
    (if (f64.lt (local.get $l) (f64.const 1e-9)) (then (return (i32.const 0))))
    (local.set $dx (f64.div (local.get $vx) (local.get $l)))
    (local.set $dy (f64.div (local.get $vy) (local.get $l)))
    ;; projections; orient the line so u increases along the chain
    (local.set $k (i32.const 0))
    (loop $proj
      (local.set $i (i32.load (i32.add (local.get $ptr) (i32.shl (local.get $k) (i32.const 2)))))
      (f64.store offset={{S_US}} (i32.shl (local.get $k) (i32.const 3))
        (f64.add
          (f64.mul (f64.sub (call $sf (local.get $i) (i32.const 0)) (local.get $mx)) (local.get $dx))
          (f64.mul (f64.sub (call $sf (local.get $i) (i32.const 4)) (local.get $my)) (local.get $dy))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $proj (i32.lt_s (local.get $k) (local.get $m))))
    (if (f64.lt (f64.load offset={{S_US}} (i32.shl (i32.sub (local.get $m) (i32.const 1)) (i32.const 3))) (f64.load offset={{S_US}} (i32.const 0)))
      (then
        (local.set $dx (f64.neg (local.get $dx)))
        (local.set $dy (f64.neg (local.get $dy)))
        (local.set $k (i32.const 0))
        (loop $neg
          (f64.store offset={{S_US}} (i32.shl (local.get $k) (i32.const 3)) (f64.neg (f64.load offset={{S_US}} (i32.shl (local.get $k) (i32.const 3)))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br_if $neg (i32.lt_s (local.get $k) (local.get $m))))))
    ;; gaps (must be strictly positive)
    (local.set $k (i32.const 1))
    (loop $gp
      (local.set $w (f64.sub (f64.load offset={{S_US}} (i32.shl (local.get $k) (i32.const 3))) (f64.load offset={{S_US}} (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 3)))))
      (if (f64.le (local.get $w) (f64.const 0.5)) (then (return (i32.const 0))))
      (f64.store offset={{S_GAPS}} (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 3)) (local.get $w))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $gp (i32.lt_s (local.get $k) (local.get $m))))
    ;; initial integer steps from locally estimated cell width
    (i32.store offset={{S_NS}} (i32.const 0) (i32.const 0))
    (local.set $k (i32.const 0))
    (loop $st
      (local.set $lo (select (i32.const 0) (i32.sub (local.get $k) (i32.const 3)) (i32.lt_s (i32.sub (local.get $k) (i32.const 3)) (i32.const 0))))
      (local.set $hi (select (i32.sub (local.get $m) (i32.const 2)) (i32.add (local.get $k) (i32.const 3)) (i32.gt_s (i32.add (local.get $k) (i32.const 3)) (i32.sub (local.get $m) (i32.const 2)))))
      (local.set $w (call $cell_from_gaps (local.get $lo) (i32.add (i32.sub (local.get $hi) (local.get $lo)) (i32.const 1))))
      (local.set $step (call $clampi (call $iround (f64.div (f64.load offset={{S_GAPS}} (i32.shl (local.get $k) (i32.const 3))) (local.get $w))) (i32.const 1) (i32.const 6)))
      (i32.store offset={{S_NS}} (i32.shl (i32.add (local.get $k) (i32.const 1)) (i32.const 2))
        (i32.add (i32.load offset={{S_NS}} (i32.shl (local.get $k) (i32.const 2))) (local.get $step)))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $st (i32.lt_s (local.get $k) (i32.sub (local.get $m) (i32.const 1)))))
    (if (i32.eqz (call $fit_ruler (local.get $m))) (then (return (i32.const 0))))
    ;; re-index with the projective model twice (removes perspective drift)
    (local.set $it (i32.const 0))
    (loop $re
      (local.set $n0 (call $rulerN (f64.load offset={{S_US}} (i32.const 0))))
      (if (i32.eqz (call $finite (local.get $n0))) (then (return (i32.const 0))))
      (local.set $k (i32.const 0))
      (loop $ri
        (local.set $nf (f64.sub (call $rulerN (f64.load offset={{S_US}} (i32.shl (local.get $k) (i32.const 3)))) (local.get $n0)))
        (if (i32.eqz (call $finite (local.get $nf))) (then (return (i32.const 0))))
        (i32.store offset={{S_NS}} (i32.shl (local.get $k) (i32.const 2)) (call $iround (local.get $nf)))
        (if (i32.gt_s (local.get $k) (i32.const 0))
          (then
            (local.set $g0 (i32.sub (i32.load offset={{S_NS}} (i32.shl (local.get $k) (i32.const 2))) (i32.load offset={{S_NS}} (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 2)))))
            (if (i32.or (i32.lt_s (local.get $g0) (i32.const 1)) (i32.gt_s (local.get $g0) (i32.const 6))) (then (return (i32.const 0))))))
        (local.set $k (i32.add (local.get $k) (i32.const 1)))
        (br_if $ri (i32.lt_s (local.get $k) (local.get $m))))
      (if (i32.eqz (call $fit_ruler (local.get $m))) (then (return (i32.const 0))))
      (local.set $it (i32.add (local.get $it) (i32.const 1)))
      (br_if $re (i32.lt_s (local.get $it) (i32.const 2))))
    ;; residual in cells
    (local.set $k (i32.const 0))
    (loop $rs
      (local.set $nf (f64.convert_i32_s (i32.load offset={{S_NS}} (i32.shl (local.get $k) (i32.const 2)))))
      (local.set $e (f64.div (f64.sub (f64.load offset={{S_US}} (i32.shl (local.get $k) (i32.const 3))) (call $rulerU (local.get $nf))) (call $rulerStep (local.get $nf))))
      (local.set $e2 (f64.add (local.get $e2) (f64.mul (local.get $e) (local.get $e))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $rs (i32.lt_s (local.get $k) (local.get $m))))
    (local.set $e (f64.sqrt (f64.div (local.get $e2) (f64.convert_i32_s (local.get $m)))))
    (if (i32.eqz (f64.lt (local.get $e) (f64.const 0.18))) (then (return (i32.const 0))))
    (local.set $nk (i32.load offset={{S_NS}} (i32.shl (i32.sub (local.get $m) (i32.const 1)) (i32.const 2))))
    (local.set $cell (f64.div
      (f64.abs (f64.sub (f64.load offset={{S_US}} (i32.shl (i32.sub (local.get $m) (i32.const 1)) (i32.const 3))) (f64.load offset={{S_US}} (i32.const 0))))
      (f64.convert_i32_s (select (local.get $nk) (i32.const 1) (i32.gt_s (local.get $nk) (i32.const 1))))))
    ;; capacity
    (if (i32.or (i32.ge_s (global.get $nFrag) (i32.const {{MAX_FRAGS}}))
          (i32.gt_s (i32.add (global.get $fragIdxTop) (local.get $m)) (i32.const 16384)))
      (then (return (i32.const 0))))
    (local.set $rec (i32.add (i32.const {{FRAGS}}) (i32.mul (global.get $nFrag) (i32.const {{FRAG_SIZE}}))))
    (local.set $start (global.get $fragIdxTop))
    (f64.store (local.get $rec) (local.get $mx))
    (f64.store offset=8 (local.get $rec) (local.get $my))
    (f64.store offset=16 (local.get $rec) (local.get $dx))
    (f64.store offset=24 (local.get $rec) (local.get $dy))
    (f64.store offset=32 (local.get $rec) (global.get $ra))
    (f64.store offset=40 (local.get $rec) (global.get $rb))
    (f64.store offset=48 (local.get $rec) (global.get $rc))
    (f32.store offset=56 (local.get $rec) (f32.demote_f64 (local.get $cell)))
    (f32.store offset=60 (local.get $rec) (f32.demote_f64 (local.get $e)))
    (i32.store offset=64 (local.get $rec) (local.get $start))
    (i32.store offset=68 (local.get $rec) (local.get $m))
    (memory.copy (i32.add (i32.const {{FRAG_IDX}}) (i32.shl (local.get $start) (i32.const 2))) (local.get $ptr) (i32.shl (local.get $m) (i32.const 2)))
    (memory.copy (i32.add (i32.const {{FRAG_N}}) (i32.shl (local.get $start) (i32.const 2))) (i32.const {{S_NS}}) (i32.shl (local.get $m) (i32.const 2)))
    (global.set $fragIdxTop (i32.add (local.get $start) (local.get $m)))
    (global.set $nFrag (i32.add (global.get $nFrag) (i32.const 1)))
    ;; debug polyline
    (if (i32.and (call $pI (i32.const 48)) (i32.const 1))
      (then
        (local.set $dbg (global.get $dbgFragTop))
        (if (i32.le_u (i32.add (local.get $dbg) (i32.add (i32.const 4) (i32.shl (local.get $m) (i32.const 3)))) (i32.const 24576))
          (then
            (i32.store offset={{OFF_DEBUG_FRAGS}} (local.get $dbg) (local.get $m))
            (local.set $k (i32.const 0))
            (loop $dp
              (local.set $i (i32.load (i32.add (local.get $ptr) (i32.shl (local.get $k) (i32.const 2)))))
              (call $distort_pt (call $sf (local.get $i) (i32.const 0)) (call $sf (local.get $i) (i32.const 4)))
              (local.set $dby) (local.set $dbx)
              (f32.store offset={{OFF_DEBUG_FRAGS}} (i32.add (local.get $dbg) (i32.add (i32.const 4) (i32.shl (local.get $k) (i32.const 3)))) (f32.demote_f64 (local.get $dbx)))
              (f32.store offset={{OFF_DEBUG_FRAGS}} (i32.add (local.get $dbg) (i32.add (i32.const 8) (i32.shl (local.get $k) (i32.const 3)))) (f32.demote_f64 (local.get $dby)))
              (local.set $k (i32.add (local.get $k) (i32.const 1)))
              (br_if $dp (i32.lt_s (local.get $k) (local.get $m))))
            (global.set $dbgFragTop (i32.add (local.get $dbg) (i32.add (i32.const 4) (i32.shl (local.get $m) (i32.const 3)))))))))
    (i32.const 1))

  ;; fit as one fragment; otherwise split in half (overlapping by one saddle) and retry
  (func $make_fragments_rec (param $ptr i32) (param $m i32) (param $minLen i32)
    (local $h i32)
    (if (call $make_fragment (local.get $ptr) (local.get $m)) (then (return)))
    (if (i32.ge_s (local.get $m) (i32.shl (local.get $minLen) (i32.const 1)))
      (then
        (local.set $h (i32.shr_u (local.get $m) (i32.const 1)))
        (call $make_fragments_rec (local.get $ptr) (i32.add (local.get $h) (i32.const 1)) (local.get $minLen))
        (call $make_fragments_rec (i32.add (local.get $ptr) (i32.shl (local.get $h) (i32.const 2))) (i32.sub (local.get $m) (local.get $h)) (local.get $minLen)))))

  (func $edge_other (param $e i32) (param $v i32) (result i32)
    (select
      (i32.load offset={{EDGES}} (i32.add (i32.shl (local.get $e) (i32.const 3)) (i32.const 4)))
      (i32.load offset={{EDGES}} (i32.shl (local.get $e) (i32.const 3)))
      (i32.eq (i32.load offset={{EDGES}} (i32.shl (local.get $e) (i32.const 3))) (local.get $v))))

  ;; cos of the turn between (prev -> cur) and (cur -> next)
  (func $turn_cos (param $p i32) (param $c i32) (param $n i32) (result f64)
    (local $ax f64) (local $ay f64) (local $bx f64) (local $by f64)
    (local.set $ax (f64.sub (call $sf (local.get $c) (i32.const 0)) (call $sf (local.get $p) (i32.const 0))))
    (local.set $ay (f64.sub (call $sf (local.get $c) (i32.const 4)) (call $sf (local.get $p) (i32.const 4))))
    (local.set $bx (f64.sub (call $sf (local.get $n) (i32.const 0)) (call $sf (local.get $c) (i32.const 0))))
    (local.set $by (f64.sub (call $sf (local.get $n) (i32.const 4)) (call $sf (local.get $c) (i32.const 4))))
    (f64.div
      (f64.add (f64.mul (local.get $ax) (local.get $bx)) (f64.mul (local.get $ay) (local.get $by)))
      (f64.add (f64.sqrt (f64.mul (f64.add (f64.mul (local.get $ax) (local.get $ax)) (f64.mul (local.get $ay) (local.get $ay)))
                                  (f64.add (f64.mul (local.get $bx) (local.get $bx)) (f64.mul (local.get $by) (local.get $by)))))
               (f64.const 1e-12))))

  ;; edge that continues straight through `cur` when arriving from `prev` via edge `e` (-1 if none)
  (func $continue_from (param $prev i32) (param $cur i32) (param $e i32) (result i32)
    (local $k i32) (local $end i32) (local $f i32) (local $c f64) (local $bc f64) (local $best i32)
    (local.set $bc (f64.const 0.9063))
    (local.set $best (i32.const -1))
    (local.set $k (i32.load offset={{ADJ_OFF}} (i32.shl (local.get $cur) (i32.const 2))))
    (local.set $end (i32.load offset={{ADJ_OFF}} (i32.shl (i32.add (local.get $cur) (i32.const 1)) (i32.const 2))))
    (loop $l
      (if (i32.lt_s (local.get $k) (local.get $end))
        (then
          (local.set $f (i32.load offset={{ADJ_LIST}} (i32.shl (local.get $k) (i32.const 2))))
          (if (i32.ne (local.get $f) (local.get $e))
            (then
              (local.set $c (call $turn_cos (local.get $prev) (local.get $cur) (call $edge_other (local.get $f) (local.get $cur))))
              (if (f64.gt (local.get $c) (local.get $bc))
                (then (local.set $bc (local.get $c)) (local.set $best (local.get $f))))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $l))))
    (local.get $best))

  (func $in_list (param $ptr i32) (param $n i32) (param $v i32) (result i32)
    (local $k i32)
    (loop $l
      (if (i32.lt_s (local.get $k) (local.get $n))
        (then
          (if (i32.eq (i32.load (i32.add (local.get $ptr) (i32.shl (local.get $k) (i32.const 2)))) (local.get $v)) (then (return (i32.const 1))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $l))))
    (i32.const 0))

  ;; chains of straight, collinear links -> fragments. Returns the fragment count.
  (func $extract_fragments (export "extract_fragments") (result i32)
    (local $n i32) (local $m i32) (local $e i32) (local $i i32) (local $a i32) (local $b i32) (local $acc i32)
    (local $fwd i32) (local $back i32) (local $merged i32) (local $nf i32) (local $nb i32) (local $prev i32) (local $cur i32) (local $f i32) (local $nx i32) (local $ce i32)
    (local $k i32) (local $minLen i32) (local $len i32)
    (local.set $n (global.get $nSad))
    (local.set $m (global.get $nEdge))
    (local.set $minLen (call $pI (i32.const 36)))
    (local.set $fwd (i32.const {{CHAIN}}))
    (local.set $back (i32.add (i32.const {{CHAIN}}) (i32.const 2048)))
    (local.set $merged (i32.add (i32.const {{CHAIN}}) (i32.const 4096)))
    ;; CSR adjacency over edges
    (memory.fill (i32.const {{ADJ_CNT}}) (i32.const 0) (i32.shl (i32.add (local.get $n) (i32.const 1)) (i32.const 2)))
    (local.set $e (i32.const 0))
    (loop $cnt
      (if (i32.lt_s (local.get $e) (local.get $m))
        (then
          (local.set $a (i32.shl (i32.load offset={{EDGES}} (i32.shl (local.get $e) (i32.const 3))) (i32.const 2)))
          (local.set $b (i32.shl (i32.load offset={{EDGES}} (i32.add (i32.shl (local.get $e) (i32.const 3)) (i32.const 4))) (i32.const 2)))
          (i32.store offset={{ADJ_CNT}} (local.get $a) (i32.add (i32.load offset={{ADJ_CNT}} (local.get $a)) (i32.const 1)))
          (i32.store offset={{ADJ_CNT}} (local.get $b) (i32.add (i32.load offset={{ADJ_CNT}} (local.get $b)) (i32.const 1)))
          (local.set $e (i32.add (local.get $e) (i32.const 1)))
          (br $cnt))))
    (local.set $i (i32.const 0))
    (loop $pre
      (i32.store offset={{ADJ_OFF}} (i32.shl (local.get $i) (i32.const 2)) (local.get $acc))
      (local.set $acc (i32.add (local.get $acc) (i32.load offset={{ADJ_CNT}} (i32.shl (local.get $i) (i32.const 2)))))
      (i32.store offset={{ADJ_CNT}} (i32.shl (local.get $i) (i32.const 2)) (i32.const 0))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $pre (i32.lt_s (local.get $i) (local.get $n))))
    (i32.store offset={{ADJ_OFF}} (i32.shl (local.get $n) (i32.const 2)) (local.get $acc))
    (local.set $e (i32.const 0))
    (loop $fill
      (if (i32.lt_s (local.get $e) (local.get $m))
        (then
          (local.set $k (i32.const 0))
          (loop $both
            (local.set $a (i32.load offset={{EDGES}} (i32.add (i32.shl (local.get $e) (i32.const 3)) (i32.shl (local.get $k) (i32.const 2)))))
            (i32.store offset={{ADJ_LIST}}
              (i32.shl (i32.add (i32.load offset={{ADJ_OFF}} (i32.shl (local.get $a) (i32.const 2)))
                                (i32.load offset={{ADJ_CNT}} (i32.shl (local.get $a) (i32.const 2)))) (i32.const 2))
              (local.get $e))
            (i32.store offset={{ADJ_CNT}} (i32.shl (local.get $a) (i32.const 2)) (i32.add (i32.load offset={{ADJ_CNT}} (i32.shl (local.get $a) (i32.const 2))) (i32.const 1)))
            (local.set $k (i32.add (local.get $k) (i32.const 1)))
            (br_if $both (i32.lt_s (local.get $k) (i32.const 2))))
          (local.set $e (i32.add (local.get $e) (i32.const 1)))
          (br $fill))))
    (memory.fill (i32.const {{EDGE_SEEN}}) (i32.const 0) (local.get $m))
    (global.set $nFrag (i32.const 0))
    (global.set $fragIdxTop (i32.const 0))
    (global.set $dbgFragTop (i32.const 0))
    (local.set $e (i32.const 0))
    (loop $edges
      (if (i32.lt_s (local.get $e) (local.get $m))
        (then
          (if (i32.eqz (i32.load8_u offset={{EDGE_SEEN}} (local.get $e)))
            (then
              (i32.store8 offset={{EDGE_SEEN}} (local.get $e) (i32.const 1))
              (local.set $a (i32.load offset={{EDGES}} (i32.shl (local.get $e) (i32.const 3))))
              (local.set $b (i32.load offset={{EDGES}} (i32.add (i32.shl (local.get $e) (i32.const 3)) (i32.const 4))))
              (i32.store (local.get $fwd) (local.get $a))
              (i32.store offset=4 (local.get $fwd) (local.get $b))
              (local.set $nf (i32.const 2))
              (local.set $prev (local.get $a)) (local.set $cur (local.get $b)) (local.set $ce (local.get $e))
              (block $fdone
                (loop $fl
                  (br_if $fdone (i32.ge_s (local.get $nf) (i32.const 400)))
                  (local.set $f (call $continue_from (local.get $prev) (local.get $cur) (local.get $ce)))
                  (br_if $fdone (i32.lt_s (local.get $f) (i32.const 0)))
                  (br_if $fdone (i32.load8_u offset={{EDGE_SEEN}} (local.get $f)))
                  (i32.store8 offset={{EDGE_SEEN}} (local.get $f) (i32.const 1))
                  (local.set $nx (call $edge_other (local.get $f) (local.get $cur)))
                  (br_if $fdone (call $in_list (local.get $fwd) (local.get $nf) (local.get $nx)))
                  (i32.store (i32.add (local.get $fwd) (i32.shl (local.get $nf) (i32.const 2))) (local.get $nx))
                  (local.set $nf (i32.add (local.get $nf) (i32.const 1)))
                  (local.set $prev (local.get $cur)) (local.set $cur (local.get $nx)) (local.set $ce (local.get $f))
                  (br $fl)))
              (local.set $nb (i32.const 0))
              (local.set $prev (local.get $b)) (local.set $cur (local.get $a)) (local.set $ce (local.get $e))
              (block $bdone
                (loop $bl
                  (br_if $bdone (i32.ge_s (local.get $nb) (i32.const 400)))
                  (local.set $f (call $continue_from (local.get $prev) (local.get $cur) (local.get $ce)))
                  (br_if $bdone (i32.lt_s (local.get $f) (i32.const 0)))
                  (br_if $bdone (i32.load8_u offset={{EDGE_SEEN}} (local.get $f)))
                  (i32.store8 offset={{EDGE_SEEN}} (local.get $f) (i32.const 1))
                  (local.set $nx (call $edge_other (local.get $f) (local.get $cur)))
                  (br_if $bdone (i32.or (call $in_list (local.get $fwd) (local.get $nf) (local.get $nx)) (call $in_list (local.get $back) (local.get $nb) (local.get $nx))))
                  (i32.store (i32.add (local.get $back) (i32.shl (local.get $nb) (i32.const 2))) (local.get $nx))
                  (local.set $nb (i32.add (local.get $nb) (i32.const 1)))
                  (local.set $prev (local.get $cur)) (local.set $cur (local.get $nx)) (local.set $ce (local.get $f))
                  (br $bl)))
              ;; merged = reverse(back) ++ fwd
              (local.set $len (i32.add (local.get $nb) (local.get $nf)))
              (local.set $k (i32.const 0))
              (loop $mb
                (if (i32.lt_s (local.get $k) (local.get $nb))
                  (then
                    (i32.store (i32.add (local.get $merged) (i32.shl (local.get $k) (i32.const 2)))
                      (i32.load (i32.add (local.get $back) (i32.shl (i32.sub (i32.sub (local.get $nb) (i32.const 1)) (local.get $k)) (i32.const 2)))))
                    (local.set $k (i32.add (local.get $k) (i32.const 1)))
                    (br $mb))))
              (memory.copy (i32.add (local.get $merged) (i32.shl (local.get $nb) (i32.const 2))) (local.get $fwd) (i32.shl (local.get $nf) (i32.const 2)))
              (if (i32.ge_s (local.get $len) (local.get $minLen))
                (then (call $make_fragments_rec (local.get $merged) (select (local.get $len) (i32.const 500) (i32.lt_s (local.get $len) (i32.const 500))) (local.get $minLen))))))
          (local.set $e (i32.add (local.get $e) (i32.const 1)))
          (br $edges))))
    (global.get $nFrag))

  (func $prep_sparse (export "prep_sparse") (param $w i32) (param $h i32)
    (global.set $imgW (local.get $w))
    (global.set $imgH (local.get $h))
    (call $load_camera (local.get $w) (local.get $h))
    (call $build_grid))
