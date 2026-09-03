/** Instanced quad shaders for the shared monitor-wall renderer. */

export const MULTI_SLOT_VERTEX_SHADER = /* glsl */ `#version 300 es
in vec2 a_pos;
in vec2 a_uv;
in vec2 i_offset;
in vec2 i_size;
in vec2 i_videoSize;
in float i_layer;

out vec2 v_uv;
out vec2 v_slotSize;
out vec2 v_videoSize;
flat out int v_layer;

uniform vec2 u_canvasSize;

void main() {
  vec2 px = (a_pos * 0.5 + 0.5) * i_size + i_offset;
  vec2 ndc = (px / u_canvasSize) * 2.0 - 1.0;
  v_uv = a_uv;
  v_slotSize = i_size;
  v_videoSize = i_videoSize;
  v_layer = int(i_layer + 0.5);
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

export const MULTI_SLOT_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;

in vec2 v_uv;
in vec2 v_slotSize;
in vec2 v_videoSize;
flat in int v_layer;
out vec4 outColor;

uniform sampler2DArray u_sampler;
uniform vec2 u_textureSize;
uniform float u_radius;

void main() {
  float radius = min(u_radius, min(v_slotSize.x, v_slotSize.y) * 0.5);
  vec2 distanceToCorner = min(v_uv, 1.0 - v_uv) * v_slotSize;
  if (radius > 0.0 && (distanceToCorner.x < radius || distanceToCorner.y < radius)) {
    vec2 corner = max(vec2(radius) - distanceToCorner, vec2(0.0));
    if (length(corner) > radius) discard;
  }

  // Frames are uploaded into the lower-left portion of their fixed texture layer.
  vec2 sourceExtent = max(v_videoSize - vec2(1.0), vec2(0.0));
  vec2 sourceUv = (v_uv * sourceExtent + vec2(0.5)) / u_textureSize;
  outColor = texture(u_sampler, vec3(sourceUv, float(v_layer)));
}
`;

/** Same instanced geometry, sampling one per-slot TEXTURE_2D fallback texture. */
export const SINGLE_TEXTURE_FRAGMENT_SHADER = /* glsl */ `#version 300 es
precision highp float;

in vec2 v_uv;
in vec2 v_slotSize;
in vec2 v_videoSize;
out vec4 outColor;

uniform sampler2D u_sampler;
uniform vec2 u_textureSize;
uniform float u_radius;

void main() {
  float radius = min(u_radius, min(v_slotSize.x, v_slotSize.y) * 0.5);
  vec2 distanceToCorner = min(v_uv, 1.0 - v_uv) * v_slotSize;
  if (radius > 0.0 && (distanceToCorner.x < radius || distanceToCorner.y < radius)) {
    vec2 corner = max(vec2(radius) - distanceToCorner, vec2(0.0));
    if (length(corner) > radius) discard;
  }

  vec2 sourceExtent = max(v_videoSize - vec2(1.0), vec2(0.0));
  vec2 sourceUv = (v_uv * sourceExtent + vec2(0.5)) / u_textureSize;
  outColor = texture(u_sampler, sourceUv);
}
`;
