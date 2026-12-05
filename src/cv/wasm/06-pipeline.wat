;; ---------------------------------------------------------------------------
;; 06-pipeline.wat: temporal tracking + the per-frame entry points.
;;
;; Track record (TRACK_SIZE B): i32 id | active | lastFrame | misses | age | havePrev | f64[9] H @24 | f64[9] Hprev @96
;; Tracked markers are re-acquired directly from their predicted homography by matching the marker's own known
;; X-junctions (with polarity): any two partially visible edges are enough, no fragment detection involved.
;; ---------------------------------------------------------------------------

  (func $trk (param $t i32) (result i32) (i32.add (i32.const {{TRACKS}}) (i32.mul (local.get $t) (i32.const {{TRACK_SIZE}}))))

  ;; Translation rescue for fast motion: median offset between the predicted junctions and their nearest same-polarity saddles.
  ;; Writes the shifted homography to S_HE; returns 1 on success.
  (func $shift_rescue (param $H i32) (param $pts i32) (param $np i32) (result i32)
    (local $k i32) (local $p i32) (local $x f64) (local $y f64) (local $cell f64) (local $r f64) (local $j i32) (local $n i32) (local $dx f64) (local $dy f64)
    (local $i i32) (local $a i32) (local $t f64) (local $mx f64) (local $my f64)
    (loop $pt
      (local.set $p (i32.add (local.get $pts) (i32.mul (local.get $k) (i32.const {{PT_SIZE}}))))
      (local.set $x (f64.promote_f32 (f32.load (local.get $p))))
      (local.set $y (f64.promote_f32 (f32.load offset=4 (local.get $p))))
      (call $jac (local.get $H) (local.get $x) (local.get $y))
      (local.set $cell (f64.min
        (f64.sqrt (f64.add (f64.mul (global.get $j00) (global.get $j00)) (f64.mul (global.get $j01) (global.get $j01))))
        (f64.sqrt (f64.add (f64.mul (global.get $j10) (global.get $j10)) (f64.mul (global.get $j11) (global.get $j11))))))
      (if (f64.gt (local.get $cell) (f64.const 1.2))
        (then
          (local.set $r (f64.min (f64.const 36) (f64.mul (f64.const 3.2) (local.get $cell))))
          (local.set $j (call $nearest (global.get $hu) (global.get $hv) (local.get $r) (i32.const 1) (f64.const 0) (f64.const 0) (i32.load offset=16 (local.get $p))))
          (if (i32.ge_s (local.get $j) (i32.const 0))
            (then
              (f64.store offset={{S_PTS}} (i32.shl (local.get $n) (i32.const 3)) (f64.sub (call $sf (local.get $j) (i32.const 0)) (global.get $hu)))
              (f64.store offset={{S_PTS_DY}} (i32.shl (local.get $n) (i32.const 3)) (f64.sub (call $sf (local.get $j) (i32.const 4)) (global.get $hv)))
              (local.set $n (i32.add (local.get $n) (i32.const 1)))))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $pt (i32.lt_s (local.get $k) (local.get $np))))
    (if (i32.lt_s (local.get $n) (i32.const 6)) (then (return (i32.const 0))))
    ;; insertion sort both offset arrays, take the medians
    (local.set $a (i32.const 0))
    (loop $arr
      (local.set $i (i32.const 1))
      (loop $ins
        (if (i32.lt_s (local.get $i) (local.get $n))
          (then
            (local.set $t (f64.load offset={{S_PTS}} (i32.add (i32.shl (local.get $i) (i32.const 3)) (i32.mul (local.get $a) (i32.const {{MEDGAP}})))))
            (local.set $k (local.get $i))
            (loop $sh
              (if (i32.and (i32.gt_s (local.get $k) (i32.const 0))
                    (f64.gt (f64.load offset={{S_PTS}} (i32.add (i32.shl (select (i32.sub (local.get $k) (i32.const 1)) (i32.const 0) (i32.gt_s (local.get $k) (i32.const 0))) (i32.const 3)) (i32.mul (local.get $a) (i32.const {{MEDGAP}})))) (local.get $t)))
                (then
                  (f64.store offset={{S_PTS}} (i32.add (i32.shl (local.get $k) (i32.const 3)) (i32.mul (local.get $a) (i32.const {{MEDGAP}})))
                    (f64.load offset={{S_PTS}} (i32.add (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 3)) (i32.mul (local.get $a) (i32.const {{MEDGAP}})))))
                  (local.set $k (i32.sub (local.get $k) (i32.const 1)))
                  (br $sh))))
            (f64.store offset={{S_PTS}} (i32.add (i32.shl (local.get $k) (i32.const 3)) (i32.mul (local.get $a) (i32.const {{MEDGAP}}))) (local.get $t))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $ins))))
      (local.set $a (i32.add (local.get $a) (i32.const 1)))
      (br_if $arr (i32.lt_s (local.get $a) (i32.const 2))))
    (local.set $mx (f64.load offset={{S_PTS}} (i32.shl (i32.shr_u (local.get $n) (i32.const 1)) (i32.const 3))))
    (local.set $my (f64.load offset={{S_PTS}} (i32.add (i32.shl (i32.shr_u (local.get $n) (i32.const 1)) (i32.const 3)) (i32.const {{MEDGAP}}))))
    (local.set $mx (f64.max (f64.const -36) (f64.min (f64.const 36) (local.get $mx))))
    (local.set $my (f64.max (f64.const -36) (f64.min (f64.const 36) (local.get $my))))
    ;; H' = T(mx, my) * H : row0 += mx * row2, row1 += my * row2
    (memory.copy (i32.const {{S_HE}}) (local.get $H) (i32.const 72))
    (local.set $k (i32.const 0))
    (loop $row
      (f64.store offset={{S_HE}} (i32.shl (local.get $k) (i32.const 3))
        (f64.add (f64.load offset={{S_HE}} (i32.shl (local.get $k) (i32.const 3)))
                 (f64.mul (local.get $mx) (f64.load offset={{S_HE}} (i32.add (i32.const 48) (i32.shl (local.get $k) (i32.const 3)))))))
      (f64.store offset={{S_HE}} (i32.add (i32.const 24) (i32.shl (local.get $k) (i32.const 3)))
        (f64.add (f64.load offset={{S_HE}} (i32.add (i32.const 24) (i32.shl (local.get $k) (i32.const 3))))
                 (f64.mul (local.get $my) (f64.load offset={{S_HE}} (i32.add (i32.const 48) (i32.shl (local.get $k) (i32.const 3)))))))
      (local.set $k (i32.add (local.get $k) (i32.const 1)))
      (br_if $row (i32.lt_s (local.get $k) (i32.const 3))))
    (i32.const 1))

  ;; refine one predicted homography against the marker's junctions; on success the result is in S_HA / S_MATCH
  (func $try_track (param $Hp i32) (param $nj i32) (result i32)
    (call $refine_lattice (local.get $Hp) (i32.const {{T_JUNC}}) (local.get $nj) (f64.const 0.45) (i32.const 3) (i32.const 2) (i32.const 8) (i32.const 1)
      (i32.const {{S_HA}}) (i32.const {{S_MATCH}})))

  (func $track_existing
    (local $t i32) (local $n i32) (local $i i32) (local $j i32) (local $key i32) (local $tr i32) (local $id i32) (local $nj i32) (local $cnt i32) (local $known i32) (local $dist i32)
    ;; active tracks, oldest first
    (loop $collect
      (if (i32.load offset=4 (call $trk (local.get $t)))
        (then
          (local.set $key (i32.load offset=16 (call $trk (local.get $t))))
          (local.set $j (local.get $n))
          (loop $sh
            (if (i32.and (i32.gt_s (local.get $j) (i32.const 0))
                  (i32.lt_s (i32.load offset=16 (call $trk (i32.load offset={{S_ORDER}} (i32.shl (select (i32.sub (local.get $j) (i32.const 1)) (i32.const 0) (i32.gt_s (local.get $j) (i32.const 0))) (i32.const 2))))) (local.get $key)))
              (then
                (i32.store offset={{S_ORDER}} (i32.shl (local.get $j) (i32.const 2)) (i32.load offset={{S_ORDER}} (i32.shl (i32.sub (local.get $j) (i32.const 1)) (i32.const 2))))
                (local.set $j (i32.sub (local.get $j) (i32.const 1)))
                (br $sh))))
          (i32.store offset={{S_ORDER}} (i32.shl (local.get $j) (i32.const 2)) (local.get $t))
          (local.set $n (i32.add (local.get $n) (i32.const 1)))))
      (local.set $t (i32.add (local.get $t) (i32.const 1)))
      (br_if $collect (i32.lt_s (local.get $t) (i32.const {{MAX_MARKERS}}))))
    (local.set $i (i32.const 0))
    (loop $each
      (if (i32.lt_s (local.get $i) (local.get $n))
        (then
          (block $next
            (local.set $tr (call $trk (i32.load offset={{S_ORDER}} (i32.shl (local.get $i) (i32.const 2)))))
            (local.set $id (i32.load (local.get $tr)))
            (local.set $nj (call $build_junctions (local.get $id) (i32.const {{T_JUNC}})))
            (local.set $cnt (i32.const 0))
            ;; 1. constant-velocity prediction H_pred = (H H_prev^-1) H
            (if (i32.and (i32.load offset=20 (local.get $tr)) (i32.eq (i32.load offset=8 (local.get $tr)) (i32.sub (global.get $frame) (i32.const 1))))
              (then
                (if (f64.ne (call $mat3_inv (i32.add (local.get $tr) (i32.const 96)) (i32.const {{S_HD}})) (f64.const 0))
                  (then
                    (call $mat3_mul (i32.add (local.get $tr) (i32.const 24)) (i32.const {{S_HD}}) (i32.const {{S_HE}}))
                    (call $mat3_mul (i32.const {{S_HE}}) (i32.add (local.get $tr) (i32.const 24)) (i32.const {{S_HD}}))
                    (local.set $cnt (call $try_track (i32.const {{S_HD}}) (local.get $nj)))))))
            ;; 2. last pose
            (if (i32.eqz (local.get $cnt))
              (then (local.set $cnt (call $try_track (i32.add (local.get $tr) (i32.const 24)) (local.get $nj)))))
            ;; 3. translation rescue (fast hand-held motion)
            (if (i32.eqz (local.get $cnt))
              (then
                (if (call $shift_rescue (i32.add (local.get $tr) (i32.const 24)) (i32.const {{T_JUNC}}) (local.get $nj))
                  (then (local.set $cnt (call $try_track (i32.const {{S_HE}}) (local.get $nj)))))))
            (br_if $next (i32.eqz (local.get $cnt)))
            ;; the bits seen through the new pose must still agree with this id
            (local.set $known (call $sample_bits (i32.const {{S_HA}})))
            (local.set $dist (call $id_distance (local.get $id)))
            (br_if $next (i32.and (i32.ge_s (local.get $known) (i32.const 12))
              (f64.gt (f64.convert_i32_s (local.get $dist)) (f64.add (f64.mul (f64.const 0.25) (f64.convert_i32_s (local.get $known))) (f64.const 2)))))
            (call $claim (i32.const {{S_MATCH}}) (local.get $nj))
            (call $emit_marker (local.get $id) (i32.const {{S_HA}}) (local.get $cnt) (local.get $known) (local.get $dist) (i32.const 0) (i32.const 0)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $each)))))

  ;; adopt this frame's markers into the track table, age out the ones that went missing
  (func $update_tracks
    (local $k i32) (local $t i32) (local $tr i32) (local $rec i32) (local $id i32) (local $found i32) (local $maxMiss i32)
    (local.set $maxMiss (call $pI (i32.const 44)))
    (loop $mk
      (if (i32.lt_s (local.get $k) (global.get $nMarkers))
        (then
          (local.set $rec (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (local.get $k) (i32.const {{MARKER_SIZE}}))))
          (local.set $id (i32.load (local.get $rec)))
          (local.set $found (i32.const -1))
          (local.set $t (i32.const 0))
          (loop $find
            (if (i32.and (i32.load offset=4 (call $trk (local.get $t))) (i32.eq (i32.load (call $trk (local.get $t))) (local.get $id)))
              (then (local.set $found (local.get $t))))
            (local.set $t (i32.add (local.get $t) (i32.const 1)))
            (br_if $find (i32.lt_s (local.get $t) (i32.const {{MAX_MARKERS}}))))
          (if (i32.lt_s (local.get $found) (i32.const 0))
            (then
              (local.set $t (i32.const 0))
              (loop $free
                (if (i32.and (i32.lt_s (local.get $found) (i32.const 0)) (i32.eqz (i32.load offset=4 (call $trk (local.get $t)))))
                  (then (local.set $found (local.get $t))))
                (local.set $t (i32.add (local.get $t) (i32.const 1)))
                (br_if $free (i32.lt_s (local.get $t) (i32.const {{MAX_MARKERS}}))))
              (if (i32.ge_s (local.get $found) (i32.const 0))
                (then
                  (local.set $tr (call $trk (local.get $found)))
                  (i32.store (local.get $tr) (local.get $id))
                  (i32.store offset=4 (local.get $tr) (i32.const 1))
                  (i32.store offset=8 (local.get $tr) (global.get $frame))
                  (i32.store offset=12 (local.get $tr) (i32.const 0))
                  (i32.store offset=16 (local.get $tr) (i32.const 0))
                  (i32.store offset=20 (local.get $tr) (i32.const 0))
                  (memory.copy (i32.add (local.get $tr) (i32.const 24)) (i32.add (local.get $rec) (i32.const 32)) (i32.const 72)))))
            (else
              (local.set $tr (call $trk (local.get $found)))
              (if (i32.eq (i32.load offset=8 (local.get $tr)) (i32.sub (global.get $frame) (i32.const 1)))
                (then
                  (memory.copy (i32.add (local.get $tr) (i32.const 96)) (i32.add (local.get $tr) (i32.const 24)) (i32.const 72))
                  (i32.store offset=20 (local.get $tr) (i32.const 1)))
                (else (i32.store offset=20 (local.get $tr) (i32.const 0))))
              (memory.copy (i32.add (local.get $tr) (i32.const 24)) (i32.add (local.get $rec) (i32.const 32)) (i32.const 72))
              (i32.store offset=8 (local.get $tr) (global.get $frame))
              (i32.store offset=12 (local.get $tr) (i32.const 0))
              (i32.store offset=16 (local.get $tr) (i32.add (i32.load offset=16 (local.get $tr)) (i32.const 1)))))
          (if (i32.ge_s (local.get $found) (i32.const 0))
            (then (i32.store offset=16 (local.get $rec) (i32.load offset=16 (call $trk (local.get $found))))))
          (local.set $k (i32.add (local.get $k) (i32.const 1)))
          (br $mk))))
    (local.set $t (i32.const 0))
    (loop $age
      (local.set $tr (call $trk (local.get $t)))
      (if (i32.and (i32.load offset=4 (local.get $tr)) (i32.ne (i32.load offset=8 (local.get $tr)) (global.get $frame)))
        (then
          (i32.store offset=12 (local.get $tr) (i32.add (i32.load offset=12 (local.get $tr)) (i32.const 1)))
          (if (i32.gt_s (i32.load offset=12 (local.get $tr)) (local.get $maxMiss))
            (then (i32.store offset=4 (local.get $tr) (i32.const 0))))))
      (local.set $t (i32.add (local.get $t) (i32.const 1)))
      (br_if $age (i32.lt_s (local.get $t) (i32.const {{MAX_MARKERS}})))))

  ;; sort markers by id, then corners + pose
  (func $finalize_markers
    (local $i i32) (local $j i32) (local $rec i32) (local $id i32) (local $c i32) (local $x f64) (local $y f64)
    (local.set $i (i32.const 1))
    (loop $sort
      (if (i32.lt_s (local.get $i) (global.get $nMarkers))
        (then
          (local.set $rec (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (local.get $i) (i32.const {{MARKER_SIZE}}))))
          (memory.copy (i32.const {{S_REC}}) (local.get $rec) (i32.const {{MARKER_SIZE}}))
          (local.set $id (i32.load (local.get $rec)))
          (local.set $j (local.get $i))
          (loop $sh
            (if (i32.and (i32.gt_s (local.get $j) (i32.const 0))
                  (i32.gt_s (i32.load offset={{OFF_MARKERS}} (i32.mul (select (i32.sub (local.get $j) (i32.const 1)) (i32.const 0) (i32.gt_s (local.get $j) (i32.const 0))) (i32.const {{MARKER_SIZE}}))) (local.get $id)))
              (then
                (memory.copy
                  (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (local.get $j) (i32.const {{MARKER_SIZE}})))
                  (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (i32.sub (local.get $j) (i32.const 1)) (i32.const {{MARKER_SIZE}})))
                  (i32.const {{MARKER_SIZE}}))
                (local.set $j (i32.sub (local.get $j) (i32.const 1)))
                (br $sh))))
          (memory.copy (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (local.get $j) (i32.const {{MARKER_SIZE}}))) (i32.const {{S_REC}}) (i32.const {{MARKER_SIZE}}))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $sort))))
    (local.set $i (i32.const 0))
    (loop $each
      (if (i32.lt_s (local.get $i) (global.get $nMarkers))
        (then
          (local.set $rec (i32.add (i32.const {{OFF_MARKERS}}) (i32.mul (local.get $i) (i32.const {{MARKER_SIZE}}))))
          (local.set $c (i32.const 0))
          (loop $corner
            (local.set $x (select (f64.const 24) (f64.const 0) (i32.or (i32.eq (local.get $c) (i32.const 1)) (i32.eq (local.get $c) (i32.const 2)))))
            (local.set $y (select (f64.const 32) (f64.const 0) (i32.ge_s (local.get $c) (i32.const 2))))
            (call $apply_h (i32.add (local.get $rec) (i32.const 32)) (local.get $x) (local.get $y))
            (local.set $y) (local.set $x)
            (call $distort_pt (local.get $x) (local.get $y))
            (local.set $y) (local.set $x)
            (f32.store offset=104 (i32.add (local.get $rec) (i32.shl (local.get $c) (i32.const 3))) (f32.demote_f64 (local.get $x)))
            (f32.store offset=108 (i32.add (local.get $rec) (i32.shl (local.get $c) (i32.const 3))) (f32.demote_f64 (local.get $y)))
            (local.set $c (i32.add (local.get $c) (i32.const 1)))
            (br_if $corner (i32.lt_s (local.get $c) (i32.const 4))))
          (if (i32.eqz (call $pose (i32.add (local.get $rec) (i32.const 32)) (i32.add (local.get $rec) (i32.const 136)) (i32.add (local.get $rec) (i32.const 172))))
            (then (memory.fill (i32.add (local.get $rec) (i32.const 136)) (i32.const 0) (i32.const 48))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $each)))))

  (func $process (param $w i32) (param $h i32) (result i32)
    (global.set $frame (i32.add (global.get $frame) (i32.const 1)))
    (global.set $imgW (local.get $w))
    (global.set $imgH (local.get $h))
    (call $load_camera (local.get $w) (local.get $h))
    (global.set $nMarkers (i32.const 0))
    (call $smooth (local.get $w) (local.get $h))
    (call $chess_response (local.get $w) (local.get $h))
    (drop (call $find_saddles (local.get $w) (local.get $h)))
    (call $undistort_saddles)
    (call $build_grid)
    (call $track_existing)
    (i32.store offset={{OFF_STATS}} (i32.const 24) (global.get $nMarkers))
    (drop (call $link_saddles))
    (drop (call $extract_fragments))
    (call $detect_new)
    (call $update_tracks)
    (call $finalize_markers)
    (i32.store offset={{OFF_STATS}} (i32.const 0) (global.get $nMarkers))
    (i32.store offset={{OFF_STATS}} (i32.const 4) (global.get $nSad))
    (i32.store offset={{OFF_STATS}} (i32.const 8) (global.get $nFrag))
    (i32.store offset={{OFF_STATS}} (i32.const 12) (global.get $nHyp))
    (i32.store offset={{OFF_STATS}} (i32.const 16) (global.get $frame))
    (i32.store offset={{OFF_STATS}} (i32.const 20) (global.get $nEdge))
    (global.get $nMarkers))

  ;; host wrote RGBA8 into OFF_RGBA
  (func (export "process_frame_rgba") (param $w i32) (param $h i32) (result i32)
    (call $rgba_to_gray (local.get $w) (local.get $h))
    (call $process (local.get $w) (local.get $h)))

  ;; host wrote 8-bit luma (stride = w) into OFF_GRAY
  (func (export "process_frame_gray") (param $w i32) (param $h i32) (result i32)
    (call $process (local.get $w) (local.get $h)))
