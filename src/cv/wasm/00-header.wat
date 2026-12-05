;; ---------------------------------------------------------------------------
;; 00-header.wat: memory, exported layout, state globals, tables, shared helpers.
;;
;; Fixed 20 MiB linear memory (never grows -> host typed-array views never detach).
;; The host writes pixels straight into OFF_GRAY / OFF_RGBA, calls one process_frame_*,
;; and reads OFF_STATS / OFF_MARKERS / OFF_DEBUG_* in place. See layout.mjs for the map.
;;
;; PARAMS (host -> wasm), byte offsets from OFF_PARAMS:
;;    0 f32 fx   4 f32 fy   8 f32 cx   12 f32 cy   16 f32 cellMm
;;   20 i32 thresh (ChESS score)  24 i32 nms radius  28 f32 maxAsym  32 f32 maxLink (px)
;;   36 i32 minFragLen  40 i32 idCount  44 i32 maxMisses  48 i32 flags (bit0 = debug output)
;;   52 i32 chess ring radius  56 i32 min known id bits to attempt a decode  60 f32 perspective ridge for the initial (two-fragment) homography
;; STATS (wasm -> host): 0 markers, 4 saddles, 8 fragments, 12 hypotheses, 16 frame, 20 fits, 24 tracked
;; MARKER record (MARKER_SIZE bytes):
;;    0 i32 id  4 i32 matches  8 i32 knownBits  12 i32 bitErrors  16 i32 age  20 i32 source(0 track,1 detect)
;;   24 f32 rms  32 f64[9] H (marker cells -> pixels)  104 f32[8] corners TL TR BR BL
;;  136 f32[9] R (row-major)  172 f32[3] t (mm, camera frame)
;; ---------------------------------------------------------------------------
  (memory (export "memory") {{PAGES}} {{PAGES}})

  (global (export "OFF_PARAMS") i32 (i32.const {{OFF_PARAMS}}))
  (global (export "OFF_STATS") i32 (i32.const {{OFF_STATS}}))
  (global (export "OFF_MARKERS") i32 (i32.const {{OFF_MARKERS}}))
  (global (export "OFF_DEBUG_SADDLES") i32 (i32.const {{OFF_DEBUG_SADDLES}}))
  (global (export "OFF_DEBUG_FRAGS") i32 (i32.const {{OFF_DEBUG_FRAGS}}))
  (global (export "OFF_RGBA") i32 (i32.const {{OFF_RGBA}}))
  (global (export "OFF_GRAY") i32 (i32.const {{OFF_GRAY}}))
  (global (export "OFF_IDLO") i32 (i32.const {{T_IDLO}}))
  (global (export "OFF_IDHI") i32 (i32.const {{T_IDHI}}))
  (global (export "MARKER_SIZE") i32 (i32.const {{MARKER_SIZE}}))
  (global (export "MAX_MARKERS") i32 (i32.const {{MAX_MARKERS}}))
  (global (export "GRAY_CAPACITY") i32 (i32.const {{GRAY_CAPACITY}}))

  ;;TABLES;;

  ;; per-frame state
  (global $frame (mut i32) (i32.const 0))
  (global $nSad (mut i32) (i32.const 0))
  (global $gridW (mut i32) (i32.const 0))
  (global $nEdge (mut i32) (i32.const 0))
  (global $nFrag (mut i32) (i32.const 0))
  (global $fragIdxTop (mut i32) (i32.const 0))
  (global $nHyp (mut i32) (i32.const 0))
  (global $nFit (mut i32) (i32.const 0))
  (global $dbgFragTop (mut i32) (i32.const 0))
  ;; sample_bits outputs
  (global $obsLo (mut i32) (i32.const 0))
  (global $obsHi (mut i32) (i32.const 0))
  (global $knLo (mut i32) (i32.const 0))
  (global $knHi (mut i32) (i32.const 0))
  (global $knownCount (mut i32) (i32.const 0))
  (global $syncAgree (mut i32) (i32.const 0))
  (global $syncAgree180 (mut i32) (i32.const 0))
  (global $syncKnown (mut i32) (i32.const 0))
  ;; decode outputs
  (global $decId (mut i32) (i32.const 0))
  (global $decDist (mut i32) (i32.const 0))
  (global $decSecond (mut i32) (i32.const 0))

  ;; ---- parameter accessors ----
  (func $pI (param $o i32) (result i32) (i32.load offset={{OFF_PARAMS}} (local.get $o)))
  (func $pF (param $o i32) (result f64) (f64.promote_f32 (f32.load offset={{OFF_PARAMS}} (local.get $o))))

  ;; ---- bilinear sample of a u8 image; returns -1 when the 2x2 footprint leaves the image ----
  (func $bilinear (param $img i32) (param $w i32) (param $h i32) (param $x f64) (param $y f64) (result f64)
    (local $x0 i32) (local $y0 i32) (local $fx f64) (local $fy f64) (local $p i32)
    (local $a f64) (local $b f64) (local $c f64) (local $d f64)
    (if (i32.eqz (i32.and
          (i32.and (f64.ge (local.get $x) (f64.const 0)) (f64.lt (local.get $x) (f64.convert_i32_s (i32.sub (local.get $w) (i32.const 1)))))
          (i32.and (f64.ge (local.get $y) (f64.const 0)) (f64.lt (local.get $y) (f64.convert_i32_s (i32.sub (local.get $h) (i32.const 1)))))))
      (then (return (f64.const -1))))
    (local.set $x0 (i32.trunc_f64_s (local.get $x)))
    (local.set $y0 (i32.trunc_f64_s (local.get $y)))
    (local.set $fx (f64.sub (local.get $x) (f64.convert_i32_s (local.get $x0))))
    (local.set $fy (f64.sub (local.get $y) (f64.convert_i32_s (local.get $y0))))
    (local.set $p (i32.add (local.get $img) (i32.add (i32.mul (local.get $y0) (local.get $w)) (local.get $x0))))
    (local.set $a (f64.convert_i32_u (i32.load8_u (local.get $p))))
    (local.set $b (f64.convert_i32_u (i32.load8_u offset=1 (local.get $p))))
    (local.set $p (i32.add (local.get $p) (local.get $w)))
    (local.set $c (f64.convert_i32_u (i32.load8_u (local.get $p))))
    (local.set $d (f64.convert_i32_u (i32.load8_u offset=1 (local.get $p))))
    (f64.add
      (f64.add (local.get $a) (f64.mul (f64.sub (local.get $b) (local.get $a)) (local.get $fx)))
      (f64.mul (local.get $fy)
        (f64.sub
          (f64.add (local.get $c) (f64.mul (f64.sub (local.get $d) (local.get $c)) (local.get $fx)))
          (f64.add (local.get $a) (f64.mul (f64.sub (local.get $b) (local.get $a)) (local.get $fx)))))))

  ;; ---- ID code table: word(id) = base ^ basis[ctz(id)] ^ word(id & (id-1)), SoA lo / hi ----
  (func $init_idtable
    (local $i i32) (local $low i32) (local $prev i32)
    (i32.store (i32.const {{T_IDLO}}) (i32.load (i32.const {{T_BCH}})))
    (i32.store (i32.const {{T_IDHI}}) (i32.load offset=4 (i32.const {{T_BCH}})))
    (local.set $i (i32.const 1))
    (loop $l
      (local.set $low (i32.ctz (local.get $i)))
      (local.set $prev (i32.and (local.get $i) (i32.sub (local.get $i) (i32.const 1))))
      (i32.store (i32.add (i32.const {{T_IDLO}}) (i32.shl (local.get $i) (i32.const 2)))
        (i32.xor
          (i32.load (i32.add (i32.const {{T_IDLO}}) (i32.shl (local.get $prev) (i32.const 2))))
          (i32.load offset=8 (i32.add (i32.const {{T_BCH}}) (i32.shl (local.get $low) (i32.const 3))))))
      (i32.store (i32.add (i32.const {{T_IDHI}}) (i32.shl (local.get $i) (i32.const 2)))
        (i32.xor
          (i32.load (i32.add (i32.const {{T_IDHI}}) (i32.shl (local.get $prev) (i32.const 2))))
          (i32.load offset=12 (i32.add (i32.const {{T_BCH}}) (i32.shl (local.get $low) (i32.const 3))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $l (i32.lt_u (local.get $i) (i32.const 4096)))))

  ;; ---- junctions of marker `id` (seam lattice points where the 4 cells form a checkerboard) ----
  ;; record: f32 x, f32 y, i32 seam0, i32 seam1, i32 polarity (+1 = cell right/below the junction is white)
  (func $build_junctions (export "build_junctions") (param $id i32) (param $dst i32) (result i32)
    (local $c i32) (local $code i32) (local $k i32) (local $bit i32) (local $lo i32) (local $hi i32)
    (local $j i32) (local $n i32) (local $x i32) (local $y i32) (local $a i32) (local $b i32) (local $cc i32) (local $d i32)
    (local $src i32) (local $o i32) (local $g i32)
    (local.set $lo (i32.load (i32.add (i32.const {{T_IDLO}}) (i32.shl (local.get $id) (i32.const 2)))))
    (local.set $hi (i32.load (i32.add (i32.const {{T_IDHI}}) (i32.shl (local.get $id) (i32.const 2)))))
    (local.set $c (i32.const 0))
    (loop $cells
      (local.set $code (i32.load16_u (i32.add (i32.const {{T_GMAP}}) (i32.shl (local.get $c) (i32.const 1)))))
      (if (i32.lt_u (local.get $code) (i32.const 2))
        (then (local.set $bit (local.get $code)))
        (else
          (local.set $k (i32.shr_u (i32.sub (local.get $code) (i32.const 2)) (i32.const 1)))
          (local.set $j (i32.shr_u (local.get $k) (i32.const 1)))
          (if (i32.and (local.get $k) (i32.const 1))
            (then
              (local.set $bit
                (if (result i32) (i32.lt_u (local.get $j) (i32.const 32))
                  (then (i32.and (i32.shr_u (local.get $lo) (local.get $j)) (i32.const 1)))
                  (else (i32.and (i32.shr_u (local.get $hi) (i32.sub (local.get $j) (i32.const 32))) (i32.const 1))))))
            (else (local.set $bit (i32.load8_u offset={{T_SYNC}} (local.get $j)))))
          ;; track A (code even): black when bit = 0; track B (code odd): black when bit = 1
          (local.set $bit
            (if (result i32) (i32.and (local.get $code) (i32.const 1))
              (then (local.get $bit))
              (else (i32.xor (local.get $bit) (i32.const 1)))))))
      (i32.store8 offset={{T_GRID}} (local.get $c) (local.get $bit))
      (local.set $c (i32.add (local.get $c) (i32.const 1)))
      (br_if $cells (i32.lt_u (local.get $c) (i32.const 768))))
    (local.set $j (i32.const 0))
    (loop $pts
      (local.set $src (i32.add (i32.const {{T_SEAM}}) (i32.mul (local.get $j) (i32.const {{PT_SIZE}}))))
      (local.set $x (i32.trunc_f32_s (f32.load (local.get $src))))
      (local.set $y (i32.trunc_f32_s (f32.load offset=4 (local.get $src))))
      (local.set $g (i32.add (i32.const {{T_GRID}}) (i32.add (i32.mul (i32.sub (local.get $y) (i32.const 1)) (i32.const 24)) (i32.sub (local.get $x) (i32.const 1)))))
      (local.set $a (i32.load8_u (local.get $g)))
      (local.set $b (i32.load8_u offset=1 (local.get $g)))
      (local.set $cc (i32.load8_u offset=24 (local.get $g)))
      (local.set $d (i32.load8_u offset=25 (local.get $g)))
      (if (i32.and (i32.and (i32.eq (local.get $a) (local.get $d)) (i32.eq (local.get $b) (local.get $cc))) (i32.ne (local.get $a) (local.get $b)))
        (then
          (local.set $o (i32.add (local.get $dst) (i32.mul (local.get $n) (i32.const {{PT_SIZE}}))))
          (f32.store (local.get $o) (f32.load (local.get $src)))
          (f32.store offset=4 (local.get $o) (f32.load offset=4 (local.get $src)))
          (i32.store offset=8 (local.get $o) (i32.load offset=8 (local.get $src)))
          (i32.store offset=12 (local.get $o) (i32.load offset=12 (local.get $src)))
          (i32.store offset=16 (local.get $o) (select (i32.const -1) (i32.const 1) (local.get $a)))
          (local.set $n (i32.add (local.get $n) (i32.const 1)))))
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br_if $pts (i32.lt_u (local.get $j) (i32.const {{SEAM_COUNT}}))))
    (local.get $n))

  (func $reset (export "reset")
    (memory.fill (i32.const {{TRACKS}}) (i32.const 0) (i32.mul (i32.const {{MAX_MARKERS}}) (i32.const {{TRACK_SIZE}})))
    (global.set $frame (i32.const 0))
    (i32.store offset={{OFF_STATS}} (i32.const 0) (i32.const 0)))

  (func $init (export "init")
    (call $init_idtable)
    (f32.store offset={{OFF_PARAMS}} (i32.const 16) (f32.const 3.34))
    (i32.store offset={{OFF_PARAMS}} (i32.const 20) (i32.const 24))
    (i32.store offset={{OFF_PARAMS}} (i32.const 24) (i32.const 2))
    (f32.store offset={{OFF_PARAMS}} (i32.const 28) (f32.const 0.6))
    (f32.store offset={{OFF_PARAMS}} (i32.const 32) (f32.const 60))
    (i32.store offset={{OFF_PARAMS}} (i32.const 36) (i32.const 4))
    (i32.store offset={{OFF_PARAMS}} (i32.const 40) (i32.const 128))
    (i32.store offset={{OFF_PARAMS}} (i32.const 44) (i32.const 8))
    (i32.store offset={{OFF_PARAMS}} (i32.const 48) (i32.const 0))
    (i32.store offset={{OFF_PARAMS}} (i32.const 52) (i32.const 3))
    (i32.store offset={{OFF_PARAMS}} (i32.const 56) (i32.const 14))
    (f32.store offset={{OFF_PARAMS}} (i32.const 60) (f32.const 0.2))
    (call $reset))
