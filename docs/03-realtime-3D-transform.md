## 1. Analysis (Pre-processing)

- Depth Estimation: Predict a per-pixel depth map Z(x,y) to lift the 2D image into 2.5D space.
- Dominant Lines & Vanishing Point: Extract structural line segments (e.g., via LSD/EDLines or HAWP/L-CNN) and estimate vanishing points (via RANSAC) to build a lightweight 3D structural wireframe.

## 2. 3D Representation

- Depth-Aware Mesh: Convert the image + depth map into a 3D triangle mesh (splitting triangles at sharp depth discontinuities so foreground objects don't smear into the background).
- 3D Wireframe: Project the dominant lines onto the depth map to form a fast, sparse 3D skeleton of the scene.

## 3. Real-Time Interactive Deformation

- Instant Wireframe Preview: As the user manipulates curvature, splines, or 3D control handles, deform the 3D wireframe in real time (zero-latency visual feedback without waiting for AI rendering).
- Mesh Warping: Apply the same 3D space deformation (e.g., spline bending, FFD, or ARAP) and Z-buffered re-projection to the underlying mesh.

## 4. AI Restoration (2.5D → 3D)

- Disocclusion & Geometry Completion: Once the user locks in the desired deformation, run an AI restoration/inpainting pass (e.g., diffusion-based inpainting or 2.5D-to-3D generation) to fill exposed gaps, synthesize occluded back-faces, and refine textures.
