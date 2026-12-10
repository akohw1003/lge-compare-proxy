// api/lge.js - 사내망·Vercel 서울 리전(icn1) 최적화 안정화 버전
const LGE_BASE = "https://www.lge.co.kr";
const KONG_BASE = "https://apiv2.lge.co.kr";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// 1) HTML 페이지 탐색용 헤더 (Origin 제거 -> Akamai 봇 오탐 방지)
const HTML_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Referer": "https://www.lge.co.kr/",
  "Sec-Fetch-Dest": "document",
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Site": "same-origin"
};

// 2) AJAX / API 호출용 헤더
const AJAX_HEADERS = {
  "User-Agent": UA,
  "Accept": "application/json, text/plain, */*",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Origin": "https://www.lge.co.kr",
  "Referer": "https://www.lge.co.kr/",
  "Sec-Fetch-Dest": "empty",
  "Sec-Fetch-Mode": "cors",
  "Sec-Fetch-Site": "same-site"
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  // 사내망 방화벽에서 간헐적으로 막히는 HTTP/3(QUIC) 대신 표준 TCP 유도
  res.setHeader("Alt-Svc", "clear");

  if (req.method === "OPTIONS") return res.status(200).end();

  const action = firstParam(req.query.action) || "search";
  // 프론트엔드 강제 재시도(_rt 파라미터) 시 CDN 캐시 우회
  const bypassCache = Boolean(firstParam(req.query._rt));

  try {
    // [1] 실시간 모델 검색
    if (action === "search") {
      const keyword = String(firstParam(req.query.q) || "").trim();
      if (!keyword) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(200).json({ count: 0, items: [] });
      }

      const enc = encodeURIComponent(keyword);
      const url = `${KONG_BASE}/searchsvc/ajax/v2/search/product?keyword=${enc}&page=1&size=15`;

      const rawText = await fetchTextWithRetry(
        url,
        { method: "GET", headers: AJAX_HEADERS },
        { attempts: 2, timeoutMs: 5500 }
      );

      const json = JSON.parse(rawText);
      const rawNodes = findProductNodes(json);
      const items = deduplicateItems(rawNodes.map(normalizeProductItem).filter(Boolean));

      // 정상 검색 결과가 있을 때만 30분 캐싱, 빈 배열([])은 절대 캐싱하지 않음
      if (items.length > 0 && !bypassCache) {
        res.setHeader("Cache-Control", "public, s-maxage=1800, stale-while-revalidate=3600");
      } else {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      }
      return res.status(200).json({ count: items.length, items });
    }

    // [2] 제품 상세 스펙 파싱
    if (action === "spec") {
      const targetPath = String(firstParam(req.query.path) || "").trim();
      const modelId = String(firstParam(req.query.modelId) || "").trim();

      const hasValidPath = targetPath.startsWith("/") && !targetPath.startsWith("//");
      if (!hasValidPath && !modelId) {
        res.setHeader("Cache-Control", "no-store");
        return res.status(400).json({ error: "유효한 제품 경로(path) 또는 modelId가 필요합니다." });
      }

      const result = await fetchSpecsSmart(hasValidPath ? targetPath : "", modelId);

      // 스펙이 0개면 502를 반환하여 CDN·브라우저 오캐싱을 원천 차단하고 프론트 재시도 유도
      if (result.specCount === 0) {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
        return res.status(502).json({ error: "스펙 데이터를 추출하지 못했습니다.", ...result });
      }

      // 충분한 스펙(5개 이상)이 추출된 정상 응답만 12시간 Edge 캐싱
      if (result.specCount >= 5 && !bypassCache) {
        res.setHeader("Cache-Control", "public, s-maxage=43200, stale-while-revalidate=86400");
      } else {
        res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
      }
      return res.status(200).json(result);
    }

    // [3] AI 비교 요약
    if (action === "ai" && req.method === "POST") {
      res.setHeader("Cache-Control", "no-store");

      const bodyObj =
        typeof req.body === "string"
          ? JSON.parse(req.body || "{}")
          : (req.body || {});
      const { modelIds = [], category = "냉장고" } = bodyObj;

      if (!Array.isArray(modelIds) || modelIds.length < 2) {
        return res.status(200).json({ summary: "" });
      }

      const payload = {
        process: "MD_comparison",
        user_info: { user_id: "TMP20240101" },
        query: { sales_target: "B2C", question: modelIds, category },
        from: "LGE.COM",
        to: "KGQA"
      };

      const rawSummary = await fetchTextWithRetry(
        `${LGE_BASE}/stream/kgqam/rest_api`,
        {
          method: "POST",
          headers: {
            ...AJAX_HEADERS,
            "Content-Type": "application/json",
            "X-Requested-With": "XMLHttpRequest"
          },
          body: JSON.stringify(payload)
        },
        { attempts: 1, timeoutMs: 12000 }
      );

      // WAF 차단 페이지나 에러 HTML이 내려온 경우 노출 차단
      const trimmed = rawSummary.trim();
      if (/^<!DOCTYPE|^<html/i.test(trimmed)) {
        return res.status(200).json({ summary: "" });
      }

      return res.status(200).json({ summary: trimmed });
    }

    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ status: "OK" });
  } catch (err) {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    return res.status(502).json({ error: err.message || "UPSTREAM_ERROR" });
  }
}

function firstParam(val) {
  return Array.isArray(val) ? val[0] : val;
}

// 헤더부터 본문(text) 수신 완료까지 전체 구간 타임아웃 보장 + 지터(Jitter) 재시도
async function fetchTextWithRetry(url, options = {}, { attempts = 2, timeoutMs = 6000 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { ...options, signal: ctrl.signal });
      if (!res.ok) {
        clearTimeout(timer);
        const statusErr = new Error(`HTTP_${res.status}`);
        // 400, 404 등 고정 오류는 재시도하지 않고 즉시 탈출
        if (res.status === 400 || res.status === 404) throw statusErr;
        lastErr = statusErr;
      } else {
        const text = await res.text(); // 본문 스트림 완료까지 타이머 유지
        clearTimeout(timer);
        return text;
      }
    } catch (err) {
      clearTimeout(timer);
      lastErr = err.name === "AbortError" ? new Error("UPSTREAM_TIMEOUT") : err;
      if (err.message === "HTTP_400" || err.message === "HTTP_404") throw err;
    }

    if (i < attempts - 1) {
      const backoff = 350 * (i + 1) + Math.floor(Math.random() * 250);
      await new Promise(r => setTimeout(r, backoff));
    }
  }
  throw lastErr;
}

// 본 페이지 실패 시에도 멈추지 않고 AJAX 스펙 API 폴백까지 끝까지 시도
async function fetchSpecsSmart(targetPath, modelId) {
  let specs = {};

  // 1차: 제품 상세 페이지(PDP) HTML 파싱
  if (targetPath) {
    try {
      const html = await fetchTextWithRetry(
        `${LGE_BASE}${targetPath}`,
        { headers: HTML_HEADERS },
        { attempts: 2, timeoutMs: 7000 }
      );
      specs = parseSpecs(html);
    } catch (err) {
      console.warn("PDP HTML fetch failed, falling back to AJAX:", err.message);
    }
  }

  // 2차: 스펙이 부족하거나 1차 HTML이 타임아웃/차단되었을 때 가벼운 AJAX 엔드포인트로 즉시 보완
  if (Object.keys(specs).length < 5 && modelId) {
    try {
      const specTxt = await fetchTextWithRetry(
        `${LGE_BASE}/mkt/ajax/product/retrieveProductSpec`,
        {
          method: "POST",
          headers: {
            ...AJAX_HEADERS,
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
            "X-Requested-With": "XMLHttpRequest"
          },
          body: new URLSearchParams({ modelId }).toString()
        },
        { attempts: 2, timeoutMs: 5000 }
      );
      specs = { ...specs, ...parseSpecs(specTxt) };
    } catch (err) {
      console.warn("AJAX spec fallback failed:", err.message);
    }
  }

  return { path: targetPath, specCount: Object.keys(specs).length, specs };
}

function findProductNodes(obj) {
  const results = [];
  function scan(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (node.length > 0 && typeof node[0] === "object" && node[0] !== null) {
        const s = node[0];
        if (s.modelId || s.modelName || s.modelUrlPath || s.sku) {
          results.push(...node);
          return;
        }
      }
      node.forEach(scan);
      return;
    }
    Object.values(node).forEach(scan);
  }
  scan(obj);
  return results;
}

function normalizeProductItem(node) {
  const rawCode = node.modelName || node.salesModelCode || node.sku || "";
  const sku = clean(rawCode).replace(/\.[A-Z0-9]+$/i, "");
  const modelId = clean(node.modelId || "");
  const rawUrl = clean(node.modelUrlPath || node.pdpUrl || "");

  if (!sku || (!rawUrl && !modelId)) return null;
  if (/^(FM-|OC-|OLW|SB-|WA-|SA-)/i.test(sku)) return null;
  if (node.modelGubun === "소모품" || node.compareAvailYn === "N") return null;

  let urlPath = rawUrl;
  if (urlPath.startsWith("http")) {
    try { urlPath = new URL(urlPath).pathname; } catch {}
  }

  const rawImg = node.mediumImageAddr || node.largeImage || node.smallImageAddr || "";
  const imageUrl = rawImg
    ? (rawImg.startsWith("http") ? rawImg : `${LGE_BASE}${rawImg.startsWith("/") ? "" : "/"}${rawImg}`)
    : "";

  return {
    modelId,
    sku,
    name: clean(node.modelDisplayName || sku),
    categoryId: clean(node.categoryId || ""),
    categoryName: clean(node.categoryName || node.superCategoryName || "가전"),
    isDotcomOnly: node.lgecomOnlyFlag === "Y" || node.lgeOnlyFlag === "Y",
    imageUrl,
    urlPath
  };
}

function deduplicateItems(list) {
  const seen = new Set();
  return list.filter(it => {
    if (seen.has(it.sku)) return false;
    seen.add(it.sku);
    return true;
  });
}

function parseSpecs(rawContent) {
  if (!rawContent) return {};
  const specs = {};

  // JSON 응답으로 내려오는 경우까지 자동 추출 지원
  const trimmed = rawContent.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      extractSpecsFromJson(parsed, specs);
      if (Object.keys(specs).length >= 5) return specs;
    } catch {}
  }

  const content = rawContent.replace(/<img[^>]*kcclogo[^>]*>/gi, "KC 인증 필");
  let specScope = content;
  const specMarkerIdx = content.search(
    /class=["'][^"']*(?:prod-spec|spec-info|spec_list|KRP0010|spec-highlight)[^"']*["']/i
  );
  if (specMarkerIdx > -1) specScope = content.slice(specMarkerIdx);

  const extractFromHtml = (targetHtml) => {
    const out = {};
    let m;

    const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
    while ((m = dlRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }

    const liRegex =
      /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
    while ((m = liRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }

    const trRegex = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
    while ((m = trRegex.exec(targetHtml)) !== null) {
      const k = clean(m[1]);
      const v = clean(m[2]);
      if (isValidSpecPair(k, v)) out[k] = v;
    }
    return out;
  };

  Object.assign(specs, extractFromHtml(specScope));
  if (Object.keys(specs).length < 8 && specScope !== content) {
    Object.assign(specs, extractFromHtml(content));
  }

  return specs;
}

function extractSpecsFromJson(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(item => extractSpecsFromJson(item, out));
    return;
  }
  const rawKey = node.specName || node.title || node.name || node.label || node.key;
  const rawVal = node.specValue || node.value || node.val || node.desc;
  if (typeof rawKey === "string" && (typeof rawVal === "string" || typeof rawVal === "number")) {
    const k = clean(rawKey);
    const v = clean(String(rawVal));
    if (isValidSpecPair(k, v)) out[k] = v;
  }
  Object.values(node).forEach(child => {
    if (typeof child === "object") extractSpecsFromJson(child, out);
    else if (typeof child === "string" && /<(?:dt|th|strong)/i.test(child)) {
      Object.assign(out, parseSpecs(child));
    }
  });
}

function isValidSpecPair(k, v) {
  if (!k || !v || k.length > 35 || v.length > 250) return false;
  if (/고객센터|상담시간|사업자등록|대표이사|통신판매/.test(k)) return false;
  if (/지켜주는|보관하는|맞춘|살려주는|더해주는|완성하는|생각하는|똑똑한\s/.test(k)) return false;
  return true;
}

function clean(str) {
  return String(str || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#40;/g, "(")
    .replace(/&#41;/g, ")")
    .replace(/\s+/g, " ")
    .trim();
}
