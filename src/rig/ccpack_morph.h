// Species-specific pose transforms and ear morphology used by the CatPack
// skeleton solver. These mirror the upstream CatRig animal hooks for the
// built-in coats; they are plain data + math with no legacy engine dependency.
#pragma once
#include <cmath>
#include <array>
#include <cstring>
#include <string>
#include <vector>
#include "ccpack_skeleton.h"

namespace ccpack {

inline void morphProportions(cc::Pose& p, double width, double length, double legHeight, double reach,
                             double headPitch, double stanceW, double legFL, double legFR,
                             double legBL, double legBR) {
    const cc::Pose original = p;
    auto scaleJoint = [&](auto& joint) {
        joint.x *= width;
        joint.z *= length;
        joint.y += legHeight * cc::clamp((joint.y - 9.0) / 20.0);
    };
    scaleJoint(p.pelvis); scaleJoint(p.chest); scaleJoint(p.head);
    double upright = cc::clamp((std::min(original.pelvis.y, original.chest.y) - 18.0) / 9.0);
    struct LRef { cc::Pose::Leg* leg; double dz; };
    LRef legs[4] = {{&p.legFL, legFL}, {&p.legFR, legFR}, {&p.legBL, legBL}, {&p.legBR, legBR}};
    for (auto& l : legs) {
        l.leg->x *= width; l.leg->y *= reach; l.leg->z *= length;
        l.leg->x *= 1 + (stanceW - 1) * upright;
        l.leg->z += l.dz * upright;
    }
    p.head.pitch += headPitch;
}

// ---- new cat breed poses (silver / devon / longhair) ----
inline void applySilverPose(cc::Pose& p) {
    morphProportions(p, 1.12, 1.03, 0.3, 0.86, 0.025, 0.86, 0, 1.6, -1, 1.5);
    p.eyes.open *= 0.81;
}
inline void applyDevonPose(cc::Pose& p) {
    const cc::Pose original = p;
    morphProportions(p, 0.93, 1.12, 8.2, 1.2, 0, 0.97, 0, 1.6, -1.4, 0.8);
    auto sm1 = [](double t) { t = cc::clamp(t); return t * t * (3 - 2 * t); };
    double relaxed = sm1((std::min(original.pelvis.y, original.chest.y) - 19.0) / 6.0)
                   * sm1((original.tail.lift - 0.29) / 0.37);
    p.tail.lift *= 1 - relaxed;
    p.tail.curlUp *= 1 - relaxed;
    p.tail.side *= 1 - 0.55 * relaxed;
    p.tail.curlSide *= 1 - 0.65 * relaxed;
    p.devonTailRelaxed = relaxed;
    p.earL.splay += 0.045;
    p.earR.splay -= 0.055;
    p.earR.pitch += 0.045;
}
inline void applyLonghairPose(cc::Pose& p) {
    morphProportions(p, 1.10, 1.02, -4.5, 0.75, 0.032, 0.86, 0, 1.6, -1.2, 1.4);
}

// ---- canine pose / ear geometry ----
struct MorphDogEarCfg { double x=0,y=0,z=0,len=0,flare=0; double thick[5]={1,1,1,1,1}, wide[5]={1,1,1,1,1}; };
struct MorphDogCfg {
    double HEAD = 1; SVec SK;
    double LOW = 0, LONG = 0, SICKLE = 0;
    std::string kind;
    MorphDogEarCfg EAR;
};
inline MorphDogCfg morphDogCfg(const std::string& key) {
    MorphDogCfg c;
    if (key == "pug") {
        c.kind = key; c.HEAD = .95; c.SK = {27, 20.8, 19.6}; c.LOW = 3;
        c.EAR = {20, 14.6, -1, 14, .45, {2.4,3,3.2,3,2.4}, {6,7,6.6,5.4,3.2}};
    } else if (key == "dachshund") {
        c.kind = key; c.HEAD = .8; c.SK = {22.2, 19.4, 21.6}; c.LOW = 10; c.LONG = 8;
        c.EAR = {17, 11.4, -4, 31, .12, {2.6,3.4,4,3.8,3}, {6,7.6,9,9,6}};
    } else {
        c.kind = "dog"; c.HEAD = .88; c.SK = {25.2, 21.3, 21}; c.SICKLE = .45;
        c.EAR = {18.6, 12.6, -3, 27.5, .16, {2.6,3.5,4.1,3.9,3}, {6.6,8.4,9,8.5,5.4}};
    }
    return c;
}
inline void applyDogPose(cc::Pose& p, const std::string& key, const AnimalCfg& spec) {
    MorphDogCfg C = morphDogCfg(key);
    double low = C.LOW, lng = C.LONG;
    if (low > 0 || lng > 0) {
        double xA = cc::clamp((p.pelvis.y - 12) / 10.0, 0, 1);
        double eA = xA * xA * (3 - 2 * xA);
        p.pelvis.y -= low * eA; p.chest.y -= low * eA; p.head.y -= low * eA;
        p.pelvis.z -= lng * eA; p.chest.z += lng * eA; p.head.z += lng * eA;
    }
    double dir[3] = {0, -1, 0};
    auto rot = [&](double v[3], double yaw, double pitch, double roll) {
        double t = v[0], l = v[1], q = v[2], cs, w, V;
        cs = std::cos(yaw); w = std::sin(yaw);
        V = t * cs - q * w; q = t * w + q * cs; t = V;
        cs = std::cos(pitch); w = std::sin(pitch);
        V = l * cs + q * w; q = -l * w + q * cs; l = V;
        cs = std::cos(roll); w = std::sin(roll);
        V = t * cs + l * w; l = -t * w + l * cs; t = V;
        v[0] = t; v[1] = l; v[2] = q;
    };
    rot(dir, p.root.yaw, p.root.pitch, p.root.roll);
    rot(dir, p.head.yaw, p.head.pitch, p.head.roll);
    double sq = std::sqrt(p.root.squash == 0 ? 1.0 : p.root.squash);
    auto Zq = [&](double mV, double AV, double oV) {
        return (mV / sq * std::sin(p.root.roll) + (AV * sq - p.root.pivotY) * std::cos(p.root.roll))
               * std::cos(p.root.pitch) - oV / sq * std::sin(p.root.pitch) + p.root.pivotY;
    };
    double SV = std::max(0.0, 8 - std::min(Zq(p.pelvis.x,p.pelvis.y,p.pelvis.z), Zq(p.chest.x,p.chest.y,p.chest.z)));
    double hp = spec.headPull;
    double mx = cc::lerp(p.chest.x,p.head.x,hp), my = cc::lerp(p.chest.y,p.head.y,hp), mz = cc::lerp(p.chest.z,p.head.z,hp);
    double EV = std::max(Zq(mx,my,mz) + SV,
        std::hypot(dir[0]*C.SK.x, std::hypot(dir[1]*C.SK.y, dir[2]*C.SK.z)) * C.HEAD) / C.HEAD;
    p.earL.g[0]=dir[0]; p.earL.g[1]=dir[1]; p.earL.g[2]=dir[2]; p.earL.floor=EV;
    p.earR.g[0]=dir[0]; p.earR.g[1]=dir[1]; p.earR.g[2]=dir[2]; p.earR.floor=EV;
    double mA = std::max(0.0, std::min(1.0, (p.tail.lift - 0.2) / 0.5));
    p.tail.curlUp += C.SICKLE * mA;
}
inline std::vector<MorphEar> dogEars(const MorphDogCfg& C, double side, const cc::Pose::Ear& pe) {
    const MorphDogEarCfg& r = C.EAR;
    int tq = 8, mA = 20;
    double bA[3] = {pe.g[0], pe.g[1], pe.g[2]};
    double Xq = (pe.floor > 50 ? 99 : pe.floor) - 2.6;
    double zq = 1.5 * pe.splay, Nq = 1.1 * pe.pitch;
    double Zq = bA[0] + side * (zq + r.flare);
    double Aq = bA[1] - 0.25;
    double dq = cc::clamp(bA[2], -0.8, 0.4) - Nq;
    { double d = std::hypot(Zq, std::hypot(Aq, dq)) + 1e-9; Zq/=d; Aq/=d; dq/=d; }
    std::vector<std::array<double,3>> Lq;
    Lq.push_back({side * r.x, r.y, r.z});
    double nV = Lq[0][0], SV = Lq[0][1], EV = Lq[0][2];
    for (int AV = 1; AV <= mA; AV++) {
        double oV = cc::ss((double)AV / mA, 0, 0.45);
        double pV = side * 0.5 * (1 - oV) + Zq * oV;
        double Rq = -0.8 * (1 - oV) + Aq * oV;
        double BV = dq * oV;
        double kV = nV * bA[0] + SV * bA[1] + EV * bA[2] - Xq;
        if (kV > -3) {
            double YV = cc::ss(kV, -3, 0);
            double nq = std::max(0.0, pV * bA[0] + Rq * bA[1] + BV * bA[2]) * YV;
            pV += side * 0.35 * YV - nq * bA[0];
            Rq -= nq * bA[1]; BV -= nq * bA[2];
        }
        double VV = r.len / mA / (std::hypot(pV, std::hypot(Rq, BV)) + 1e-9);
        nV += pV * VV; SV += Rq * VV; EV += BV * VV;
        kV = nV * bA[0] + SV * bA[1] + EV * bA[2] - Xq;
        if (kV > 0) { nV -= kV * bA[0]; SV -= kV * bA[1]; EV -= kV * bA[2]; }
        double xV = std::hypot(nV / (C.SK.x + 1.6), std::hypot(SV / (C.SK.y + 1.6), EV / (C.SK.z + 1.6)));
        if (xV < 1) { nV /= xV; SV /= xV; EV /= xV; }
        Lq.push_back({nV, SV, EV});
    }
    for (int AV = 0; AV < 14; AV++) {
        std::array<double,3> pV = Lq[0];
        for (int oV = 1; oV < mA; oV++) {
            auto Rq = Lq[oV]; auto BV = Lq[oV + 1];
            Lq[oV] = {(pV[0] + 2 * Rq[0] + BV[0]) / 4, (pV[1] + 2 * Rq[1] + BV[1]) / 4, (pV[2] + 2 * Rq[2] + BV[2]) / 4};
            pV = Rq;
        }
    }
    std::vector<MorphEar> out;
    for (int AV = 0; AV < tq; AV++) {
        double oV = 1 - (double)AV / (tq - 1);
        int pV = std::min(mA - 1, (int)std::floor(oV * mA));
        double Rq = oV * mA - pV;
        auto BV = Lq[pV], kV = Lq[pV + 1], VV = Lq[std::max(0, pV - 1)], xV = Lq[std::min(mA, pV + 2)];
        double YV = xV[0] - VV[0], nq = xV[1] - VV[1], kq = xV[2] - VV[2];
        double Hq = std::hypot(YV, std::hypot(nq, kq)) + 1e-9;
        YV /= Hq; nq /= Hq; kq /= Hq;
        double o = oV * 4; int Q = std::min(3, (int)std::floor(o));
        double w = cc::ss(o - Q, 0, 1);
        auto yf = [&](const double* F) { return F[Q] + (F[Q + 1] - F[Q]) * w; };
        MorphEar h;
        h.x = BV[0] + (kV[0] - BV[0]) * Rq;
        h.y = BV[1] + (kV[1] - BV[1]) * Rq;
        h.z = BV[2] + (kV[2] - BV[2]) * Rq;
        h.hw = yf(r.thick); h.hh = 3.6; h.th = yf(r.wide);
        h.a = std::asin(cc::clamp(-kq, -0.96, 0.96)); h.b = std::atan2(YV, -nq);
        out.push_back(h);
    }
    return out;
}

// ---- hamster / rabbit ----
static constexpr double HAM_CX = 15, HAM_CY = -8.5, HAM_CZ = 6;
static constexpr double HAM_EAR_X = 19, HAM_EAR_Y = 16, HAM_EAR_R = 7.2;
static constexpr double HAM_BZ = 0.55, HAM_HY = 0.62, HAM_HZ = 0.6, HAM_HZ0 = 4, HAM_BY = 10.5;
static constexpr double HAM_TL = -40;

inline void applyHamsterPose(cc::Pose& M) {
    const double fA = 3.14159265358979323846 / 180.0;
    auto Iq = [](double a, double b, double x) { return cc::ss(x, a, b); };
    double hAy = M.pelvis.y, dY = M.chest.y;
    double DAx = M.head.x, DAy = M.head.y, DAz = M.head.z;
    double n = DAx - M.chest.x, Y = DAy - M.chest.y, s = DAz - M.chest.z, t = dY - hAy;
    M.pelvis.y = HAM_BY + 1 + 0.36 * hAy;
    M.chest.y = M.pelvis.y - 1 + 0.62 * t;
    M.pelvis.z *= HAM_BZ;
    M.chest.z *= HAM_BZ;
    M.head.x = M.chest.x + 0.75 * n;
    M.head.y = M.chest.y + HAM_HY * Y;
    M.head.z = M.chest.z + HAM_HZ * s + HAM_HZ0;
    const auto& l = M.legFL; const auto& q = M.legFR;
    double V = Iq(0, 34, std::min(l.y, q.y)) * Iq(28, 38, std::min(l.z, q.z));
    M.chest.y += 11 * V; M.chest.z += 4 * V;
    M.head.y += 11 * V; M.head.z += 3 * V;
    if (M.legBL.y > 0) M.legBL.y *= 0.5;
    if (M.legBR.y > 0) M.legBR.y *= 0.5;
    double r = M.eyes.open;
    M.eyes.open = r < 0.42 ? 0.1 * r : cc::lerp(0.042, std::max(r, 0.6), Iq(0.42, 0.5, r));
    M.hamCheek = cc::clamp(std::max(M.tail.wave, M.spinner.alpha * (0.72 + 0.28 * std::sin(M.spinner.phase))), 0.0, 1.0);
    M.hamNose = std::sin(M.tail.phase);
    double ground = cc::clamp(M.tail.ground, 0.0, 1.0);
    M.tail.lift = cc::lerp(180.0, cc::lerp(HAM_TL, 35.0, cc::ss(t, 4.0, 16.0)), ground) * fA;
    M.tail.curlUp = 0.6;
    M.tail.side = 0.4 * cc::clamp(M.tail.side, -0.6, 0.6);
    M.tail.curlSide = 0;
    M.tail.wave = 0;
    M.tail.phase = 0;
}
inline std::vector<MorphEar> hamsterEars(double side, const cc::Pose::Ear& e) {
    double hA = -cc::clamp(e.pitch, -0.5, 1.7) * 0.8;
    double d = -0.52 - 0.5 * cc::clamp(e.splay, -0.6, 1.0);
    double DA = HAM_EAR_R;
    double n = HAM_EAR_X - 4, Y = HAM_EAR_Y - 5, s = -2;
    double t = DA * 0.95 * std::cos(hA);
    double l = DA * 0.95 * std::sin(hA);
    double hx = side * (n - t * std::sin(d)), hy = Y + t * std::cos(d), hz = s + l;
    double ha = hA, hb = side * d, hr = DA;
    std::vector<MorphEar> out;
    for (int i = 0; i < 3; i++) {
        double k = 1 - i * 0.18;
        MorphEar p;
        p.x = hx * k + side * (HAM_EAR_X - 6) * (1 - k);
        p.y = hy * k + (HAM_EAR_Y - 7) * (1 - k);
        p.z = hz * k - 2 * (1 - k);
        p.hw = p.hh = p.th = hr;
        p.a = ha; p.b = hb;
        out.push_back(p);
    }
    return out;
}

inline void applyRabbitPose(cc::Pose& M) {
    auto Iq = [](double a, double b, double x) { return cc::ss(x, a, b); };
    const double ox = M.head.x - M.chest.x;
    const double oy = M.head.y - M.chest.y;
    const double oz = M.head.z - M.chest.z;
    const double g = M.chest.y - M.pelvis.y;
    M.pelvis.y = 3.5 + 0.74 * M.pelvis.y;
    M.chest.y = M.pelvis.y - 2 + 0.86 * g;
    M.pelvis.z *= 0.72;
    M.chest.z *= 0.74;
    M.head.x = M.chest.x + 0.85 * ox;
    M.head.y = M.chest.y + 0.76 * oy;
    M.head.z = M.chest.z + 0.66 * oz + 2.5;
    const auto& C = M.legFL; const auto& w = M.legFR;
    double L = Iq(8, 34, std::min(C.y, w.y)) * Iq(28, 38, std::min(C.z, w.z));
    M.chest.y += 7 * L; M.chest.z += 5 * L;
    M.head.y += 7 * L; M.head.z += 4 * L;
    double P = M.eyes.open;
    M.eyes.open = P < 0.42 ? 0.1 * P : cc::lerp(0.042, std::max(P, 0.6), Iq(0.42, 0.5, P));
    M.rabTip = cc::clamp(M.tail.wave, -1.6, 2.2);
    M.earL.fold = M.earR.fold = M.rabTip;
    M.rabNose = std::sin(M.tail.phase);
    double EA = cc::clamp(std::atan2(M.chest.y - M.pelvis.y,
                                     std::max(4.0, std::hypot(M.chest.x - M.pelvis.x, M.chest.z - M.pelvis.z))),
                          -0.6, 0.5) * (1 - Iq(8, 18, g));
    M.tail.lift = cc::lerp(180.0, cc::lerp(-42 - 22 * EA, 12.0, Iq(8, 18, g)), cc::clamp(M.tail.ground)) * (3.14159265358979323846 / 180.0);
    M.tail.curlUp = 0; M.tail.side = 0; M.tail.curlSide = 0;
    M.tail.wave = 0; M.tail.phase = 0; M.tail.ground = 0;
}
inline std::vector<MorphEar> rabbitEarChain(int side, const cc::Pose::Ear& ear, double fold, int t) {
    std::vector<MorphEar> out;
    double qx = side * 8.5, qy = 12.0, qz = -3.0;
    double V = 35.0 / t;
    for (int g = 0; g <= t; g++) {
        double C = g / (double)t;
        double w = -(cc::clamp(ear.pitch, -0.6, 2.4) * cc::lerp(0.8, 1.06, C) + (0.12 + fold) * C * C);
        double L = -(0.2 + cc::clamp(ear.splay, -0.7, 2.2) - 0.16 * C) * side;
        double P = 0.62 + 0.38 * std::sin(std::min(1.0, C / 0.62) * 3.14159265358979323846 / 2.0)
                 - 0.5 * std::pow(cc::clamp((C - 0.62) / 0.38), 2.0);
        MorphEar e;
        e.x = qx; e.y = qy; e.z = qz;
        e.a = w; e.b = L;
        e.hw = 6.6 * P; e.hh = 2.6 + 0.6 * P; e.th = 4.0 * P;
        out.push_back(e);
        double cw = std::cos(w), sw = std::sin(w);
        qx += -std::sin(L) * cw * V;
        qy += std::cos(L) * cw * V;
        qz += sw * V;
    }
    return out;
}

// ---- new cat ears ----
struct MorphEarCfg { double baseX, tipX, baseY, height, width, roundness, inner, sweep, cup; };
inline std::vector<MorphEar> ncEars(const MorphEarCfg& C, double side, const cc::Pose::Ear& pe) {
    const int count = 17;
    std::vector<MorphEar> out;
    out.reserve(count);
    double spread = pe.splay, pitch = pe.pitch;
    const double PI = 3.14159265358979323846;
    for (int i = 0; i < count; i++) {
        double u = i / (double)(count - 1);
        double x = C.tipX + (C.baseX - C.tipX) * u - C.sweep * std::sin(PI * u);
        double length = C.height * (1 - u);
        MorphEar e;
        e.x = side * (x + length * std::sin(spread));
        e.y = C.baseY + length * std::cos(spread) * std::cos(pitch);
        e.z = -2 + length * std::sin(pitch) + C.inner * (1 - u) + C.cup * std::sin(PI * u);
        e.hw = C.roundness + C.width * std::sin(PI * u * 0.72);
        e.hh = std::max(1.5, C.height / 15.0) + u * 0.4;
        e.th = 1.4 + u * 3.6;
        e.a = pitch;
        e.b = side * spread;
        out.push_back(e);
    }
    return out;
}

inline void applySpeciesPose(const Skin& skin, cc::Pose& p, const AnimalCfg& spec) {
    if (skin.key == "silver") applySilverPose(p);
    else if (skin.key == "devon") applyDevonPose(p);
    else if (skin.key == "longhair") applyLonghairPose(p);
    else if (skin.key == "dog" || skin.key == "pug" || skin.key == "dachshund") applyDogPose(p, skin.key, spec);
    else if (skin.key == "hamster") applyHamsterPose(p);
    else if (skin.key == "rabbit") applyRabbitPose(p);
}

inline void morphEarsFn(int side, const cc::Pose::Ear& pe, const void* ctx, std::vector<MorphEar>& out) {
    const std::string& key = *static_cast<const std::string*>(ctx);
    if (key == "pug" || key == "dachshund" || key == "dog") {
        out = dogEars(morphDogCfg(key), side, pe);
    } else if (key == "panda") {
        out.clear();
        out.push_back({side * (23 + 2 * pe.splay), 18.2, -6 + 5 * pe.pitch, 0.0, 0.0, 9.5, 10.3, 8.0});
        out.push_back({(double)side * 17, 13.0, -4.0, 0.0, 0.0, 6.0, 6.0, 6.0});
    } else if (key == "maodie") {
        double fold = pe.fold;
        out.clear();
        out.push_back({side * (24 - 3 * fold), 11 - 5 * fold, -9, 0.0, -side * .8, 5.0, 4.0, 5.0});
        out.push_back({(double)side * 18, 10.0, -5.0, 0.0, 0.0, 7.0, 5.0, 6.0});
    } else if (key == "hamster") {
        out = hamsterEars(side, pe);
    } else if (key == "rabbit") {
        out = rabbitEarChain(side, pe, pe.fold, 7);
        std::reverse(out.begin(), out.end());
    } else if (key == "silver") {
        static const MorphEarCfg C{17, 20, 12, 18, 7.6, 2.2, 0, 0, 0};
        out = ncEars(C, side, pe);
    } else if (key == "devon") {
        static const MorphEarCfg C{17.4, 29, 5.8, 32, 10.4, 1.25, 2.5, 1.9, 2.4};
        out = ncEars(C, side, pe);
    } else if (key == "longhair") {
        static const MorphEarCfg C{17, 19.5, 12, 20, 7.9, 2, 0, 0, 0};
        out = ncEars(C, side, pe);
    } else if (key == "xuanfeng") {
        // 玄凤鹦鹉 crest: two tall lobes flanking the head center with a gap,
        // plus a second shorter tier — reads as the swept-back cockatiel crest.
        out.clear();
        out.push_back({side * 7.0, 31.0, 2.0, 0.0, side * 0.15, 4.2, 14.0, 4.5});
        out.push_back({side * 11.5, 25.0, 0.0, 0.0, side * 0.35, 3.6, 9.0, 3.5});
    }
}

inline double morphTailRadius(const Skin& skin, double u, const AnimalCfg& spec) {
    if (skin.key == "longhair") {
        const double PI = 3.14159265358979323846;
        return 6.7 + 3.5 * std::sin(PI * u) - 1.8 * u;
    }
    return cc::lerp(spec.tailR0, spec.tailR1, std::pow(u, 0.9));
}

inline void applySpeciesTailShape(const Skin& skin, Skeleton& sk, const cc::Pose& p, const AnimalCfg& spec) {
    if (skin.key != "devon") return;
    double relaxed = p.devonTailRelaxed;
    if (relaxed <= 0) return;
    const int last = std::min(12, std::max(1, (int)std::lround(sk.tailN)));
    SVec root = sk.tail[0], tip = sk.tail[last];
    double dx = tip.x - root.x, dz = tip.z - root.z;
    double length = std::hypot(dx, dz);
    if (length < 1) return;
    dx /= length; dz /= length;
    auto tr = [&](int i) {
        double u = cc::clamp((double)i, 0.0, spec.tailN) / spec.tailN;
        return morphTailRadius(skin, u, spec);
    };
    for (int i = 1; i <= last; i++) {
        double t = i / (double)last;
        double arc = 4 * t * (1 - t);
        double x = root.x + dx * t * 62 - dz * 5 * arc;
        double z = root.z + dz * t * 62 + dx * 5 * arc;
        double y = i == last ? root.y : std::max(p.root.y + tr(i), root.y - 15 * arc);
        sk.tail[i].x += (x - sk.tail[i].x) * relaxed;
        sk.tail[i].z += (z - sk.tail[i].z) * relaxed;
        sk.tail[i].y += (y - sk.tail[i].y) * relaxed;
    }
}

} // namespace ccpack

