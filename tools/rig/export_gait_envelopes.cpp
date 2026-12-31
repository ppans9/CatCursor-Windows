// Generates src/rig/gait_envelope_gen.h: per-coat convex collision hulls of
// every normal follow/idle frame in the gait family, normalized to
// SpriteSupply::sprite(id, 1.0) pixels. Run after adding a skin or changing
// gait-family rig geometry:
//   tools\generate-gait-envelopes.cmd
#define NOMINMAX
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <shellscalingapi.h>
#include <objbase.h>
#include <algorithm>
#include <cmath>
#include <cstdio>
#include <string>
#include <vector>
#include "../../src/pet.h"

namespace {
struct P { float x, y; };
double cross(const P& o, const P& a, const P& b) {
    return double(a.x - o.x) * (b.y - o.y) - double(a.y - o.y) * (b.x - o.x);
}
std::vector<P> hull(std::vector<P> pts) {
    std::sort(pts.begin(), pts.end(), [](const P& a, const P& b) {
        return a.x < b.x || (a.x == b.x && a.y < b.y);
    });
    pts.erase(std::unique(pts.begin(), pts.end(), [](const P& a, const P& b) {
        return a.x == b.x && a.y == b.y;
    }), pts.end());
    if (pts.size() <= 1) return pts;
    std::vector<P> h;
    for (auto& p : pts) {
        while (h.size() >= 2 && cross(h[h.size() - 2], h.back(), p) <= 0) h.pop_back();
        h.push_back(p);
    }
    const size_t lower = h.size();
    for (int i = int(pts.size()) - 2; i >= 0; --i) {
        auto& p = pts[i];
        while (h.size() > lower && cross(h[h.size() - 2], h.back(), p) <= 0) h.pop_back();
        h.push_back(p);
    }
    h.pop_back();
    return h;
}
}  // namespace

int main(int argc, char** argv) {
    CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    const char* output = argc > 1 ? argv[1] : "src/rig/gait_envelope_gen.h";
    const double kScale = 0.5;
    FILE* out = std::fopen(output, "wb");
    if (!out) {
        std::fprintf(stderr, "cannot write %s\n", output);
        return 1;
    }
    std::fprintf(out, "#pragma once\n// Generated from vector rig silhouettes; do not hand-edit.\n"
                      "// Coordinates are relative to the sprite anchor in SpriteSupply::sprite(id, 1.0) pixels.\n"
                      "namespace ccgen {\n"
                      "struct GaitEnvelope { int coat; int pointCount; const float* points; float top; };\n");
    SpriteSupply supply;
    std::vector<std::string> meta;
    for (int coat = 0; coat < kNumCoats; ++coat) {
        std::vector<int> kinds;
        if (supportsRestCycle(coat)) kinds = {ClipWalk, ClipRun, NK_Idle, NK_SlowWalk, NK_LastStep};
        else kinds = {ClipIdle, ClipWalk, ClipRun};
        std::vector<P> seen;
        int frameCount = 0;
        auto addClip = [&](int kind, int dirs, int count) {
            Clip c{kind, dirs, count};
            for (int local = 0; local < dirs * count; ++local) {
                auto sp = supply.sprite(spriteId(coat, c, local), kScale);
                std::vector<P> fp;
                fp.reserve(sp->silhouette.edge.size());
                for (const auto& e : sp->silhouette.edge)
                    fp.push_back({e.x / float(kScale), e.y / float(kScale)});
                auto fh = hull(std::move(fp));
                seen.insert(seen.end(), fh.begin(), fh.end());
                ++frameCount;
            }
        };
        for (int k : kinds) {
            if (k >= NK_PushIdle) {
                // The retired rest_clips_gen.h API is gone; read per-skin clip
                // shapes from the active CatPack exactly like the runtime does
                // (pet.h/graphics.h). clipShape fails for skins that lack the
                // clip, which is the desired skip-and-continue behavior.
                const char* contract = catpack_host::restContract(k);
                if (!contract) continue;
                const int dirs = catpack_host::restDirs(k);
                int count = 0;
                if (catpack_host::clipShape(coats[coat].key, contract, dirs, count))
                    addClip(k, dirs, count);
            } else {
                const auto* ci = &cc::clipTable()[k];
                addClip(k, ci->dirs, ci->count);
            }
        }
        const auto h = hull(std::move(seen));
        float top = 1e9f;
        for (const auto& p : h) top = std::min(top, p.y);
        std::fprintf(out, "inline const float kGaitEnvelope_%d[] = {", coat);
        for (size_t i = 0; i < h.size(); ++i)
            std::fprintf(out, "%s%.2ff,%.2ff", i ? ", " : "", h[i].x, h[i].y);
        std::fprintf(out, "};\n");
        std::fprintf(stderr, "coat %d frames %d hull %zu top %.2f\n", coat, frameCount, h.size(), top);
        char line[160];
        std::snprintf(line, sizeof(line), "  {%d, %d, kGaitEnvelope_%d, %.2ff},\n",
                      coat, int(h.size()), coat, top);
        meta.push_back(line);
    }
    std::fprintf(out, "inline const GaitEnvelope kGaitEnvelopes[] = {\n");
    for (const auto& line : meta) std::fputs(line.c_str(), out);
    std::fprintf(out, "};\ninline constexpr int kGaitEnvelopeCount = %d;\n", int(meta.size()));
    std::fprintf(out, "inline const GaitEnvelope* gaitEnvelopeFor(int coat) {\n"
                      "  for (int i = 0; i < kGaitEnvelopeCount; ++i) if (kGaitEnvelopes[i].coat == coat) return &kGaitEnvelopes[i];\n"
                      "  return nullptr;\n}\n} // namespace ccgen\n");
    std::fclose(out);
    return 0;
}