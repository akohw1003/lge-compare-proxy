// api/lge.js - v6: LG닷컴 Kong 통합검색(v2/v1) + 상세 스펙/비교 파서 본 서버 버전
const LGE_BASE = "https://www.lge.co.kr";
const KONG_BASE = "https://apiv2.lge.co.kr";

const BROWSER_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  "Accept-Language": "ko-KR,ko;q=0.9,en-US;q=0.8",
  "Origin": "https://www.lge.co.kr",
  "Referer": "https://www.lge.co.kr/"
};

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") return res.status(200).end();

  const action = req.query.action || "search";

  try {
    // [1] 모델명/키워드 실시간 제품 검색
    if (action === "search") {
      const keyword = (req.query.q || "").trim();
      if (!keyword) return res.status(200).json({ items: [] });

      const enc = encodeURIComponent(keyword);
      const attempts = [
        {
          name: "v2_get",
          url: `${KONG_BASE}/searchsvc/ajax/v2/search/product?keyword=${enc}&page=1&size=15`,
          options: { method: "GET", headers: { ...BROWSER_HEADERS, Accept: "application/json" } }
        },
        {
          name: "v1_get",
          url: `${KONG_BASE}/searchsvc/ajax/v1/search/product?keyword=${enc}&page=1&size=15`,
          options: { method: "GET", headers: { ...BROWSER_HEADERS, Accept: "application/json" } }
        },
        {
          name: "v2_post",
          url: `${KONG_BASE}/searchsvc/ajax/v2/search/product`,
          options: {
            method: "POST",
            headers: { ...BROWSER_HEADERS, "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ keyword, page: 1, size: 15 })
          }
        },
        {
          name: "multi_get",
          url: `${KONG_BASE}/searchsvc/ajax/v1/search/multi-product?keyword=${enc}&page=1&size=15`,
          options: { method: "GET", headers: { ...BROWSER_HEADERS, Accept: "application/json" } }
        }
      ];

      let items = [];
      let matchedApi = "";
      let firstRawKeys = [];
      const attemptLogs = [];

      for (const att of attempts) {
        try {
          const r = await fetch(att.url, att.options);
          const txt = await r.text();
          attemptLogs.push({ api: att.name, status: r.status, preview: txt.slice(0, 120) });

          if (r.ok && txt.trim().startsWith("{")) {
            const json = JSON.parse(txt);
            const rawNodes = findProductNodes(json);
            if (rawNodes.length > 0) {
              firstRawKeys = Object.keys(rawNodes[0]);
              const parsed = deduplicateItems(rawNodes.map(normalizeProductItem).filter(Boolean));
              if (parsed.length > 0) {
                items = parsed;
                matchedApi = att.name;
                break;
              }
            }
          }
        } catch (e) {
          attemptLogs.push({ api: att.name, err: e.message });
        }
      }

      // checkSpec=1 파라미터가 있으면 첫 번째 제품의 스펙 파싱까지 즉시 검증
      let specCheck = undefined;
      if (req.query.checkSpec === "1") {
        const commonJs = await fetchTextSafe(`${LGE_BASE}/lg5-common/js/lg.common.min.js`);
        const cookieUsage = findSnippets(commonJs, "COMPARE_COOKIE_NAME", 4, 60, 240);

        if (items.length > 0 && items[0].urlPath) {
          const specResult = await fetchSpecsByUrl(items[0].urlPath, items[0].modelId);
          specCheck = {
            testedSku: items[0].sku,
            testedUrl: items[0].urlPath,
            specCount: specResult.specCount,
            sampleSpecs: Object.entries(specResult.specs).slice(0, 10),
            firstRawKeys,
            cookieUsage
          };
        } else {
          specCheck = { attemptLogs, cookieUsage };
        }
      }

      return res.status(200).json({
        version: "v6",
        matchedApi,
        count: items.length,
        items,
        specCheck,
        debug: items.length === 0 ? attemptLogs : undefined
      });
    }

    // [2] 선택 제품 상세 스펙 조회
    if (action === "spec") {
      const targetPath = req.query.path;
      const modelId = req.query.modelId || "";
      if (!targetPath || !targetPath.startsWith("/")) {
        return res.status(400).json({ error: "유효한 제품 상세 경로(path)가 필요합니다." });
      }

      const result = await fetchSpecsByUrl(targetPath, modelId);
      res.setHeader("Cache-Control", "s-maxage=86400, stale-while-revalidate");
      return res.status(200).json(result);
    }

    // [3] LG닷컴 생성형 AI 비교 요약 조회
    if (action === "ai" && req.method === "POST") {
      const { modelIds = [], category = "가전" } = req.body || {};
      const payload = {
        process: "MD_comparison",
        user_info: { user_id: "TMP20240101" },
        query: { sales_target: "B2C", question: modelIds, category },
        from: "LGE.COM",
        to: "KGQA"
      };

      const aiRes = await fetch(`${LGE_BASE}/stream/kgqam/rest_api`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/json",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: JSON.stringify(payload)
      });

      const summary = await aiRes.text();
      return res.status(200).json({ summary });
    }

    return res.status(200).json({ status: "OK", version: "v6" });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}

// 제품 상세 페이지에서 스펙 추출
async function fetchSpecsByUrl(targetPath, modelId) {
  const pageRes = await fetch(`${LGE_BASE}${targetPath}`, {
    headers: { ...BROWSER_HEADERS, Accept: "text/html,application/xhtml+xml" }
  });
  const html = await pageRes.text();
  let specs = parseSpecs(html);

  // 상세페이지 HTML에 스펙이 적을 경우 전용 스펙 Ajax 보조 호출
  if (Object.keys(specs).length < 3 && modelId) {
    try {
      const specRes = await fetch(`${LGE_BASE}/mkt/ajax/product/retrieveProductSpec`, {
        method: "POST",
        headers: {
          ...BROWSER_HEADERS,
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: new URLSearchParams({ modelId }).toString()
      });
      const specTxt = await specRes.text();
      specs = { ...specs, ...parseSpecs(specTxt) };
    } catch {}
  }

  return {
    path: targetPath,
    specCount: Object.keys(specs).length,
    specs
  };
}

// 검색 응답 JSON 내부에서 메인 제품 배열만 정확히 추출
function findProductNodes(obj) {
  const results = [];
  function scan(node) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      if (node.length > 0 && typeof node[0] === "object" && node[0] !== null) {
        const s = node[0];
        if (s.modelId || s.modelName || s.modelUrlPath || s.sku || s.pdpUrl) {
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
  const rawCode = node.modelName || node.repModelName || node.salesModelCode || node.modelCode || node.sku || "";
  const sku = clean(rawCode).replace(/\.[A-Z0-9]+$/i, "");
  const modelId = clean(node.modelId || node.mdlId || "");
  const rawUrl = clean(node.modelUrlPath || node.pdpUrl || node.linkUrl || node.prdUrl || node.url || "");

  if (!sku || (!rawUrl && !modelId)) return null;
  // 자재/액세서리 접두어 제외
  if (/^(FM-|OC-|OLW|SB-|WA-|SA-)/i.test(sku)) return null;

  let urlPath = rawUrl;
  if (urlPath.startsWith("http")) {
    try { urlPath = new URL(urlPath).pathname; } catch {}
  }

  const rawImg =
    node.mediumImageAddr ||
    node.largeImageAddr ||
    node.smallImageAddr ||
    node.imageUrl ||
    node.imgUrl ||
    node.thumbUrl ||
    "";

  const imageUrl = rawImg
    ? (rawImg.startsWith("http") ? rawImg : `${LGE_BASE}${rawImg.startsWith("/") ? "" : "/"}${rawImg}`)
    : "";

  const rawName =
    node.modelDisplayName ||
    node.modelDisplayNamePlusSpec ||
    node.korName ||
    node.prodName ||
    node.prdNm ||
    node.title ||
    sku;

  return {
    modelId,
    sku,
    name: clean(rawName),
    price: node.maxBenefitPrice || node.benefitPrice || node.obsSellingPrice || node.sellingPrice || node.salePrice || node.price || "",
    originalPrice: node.originalPrice || node.consumerPrice || node.normalPrice || "",
    rentPrice: node.rentalPrice || node.carePrice || node.subscribePrice || node.monthlyPrice || "",
    categoryId: clean(node.categoryId || node.subCategoryId || node.superCategoryId || ""),
    categoryName: clean(node.categoryName || node.subCategoryName || ""),
    isDotcomOnly: node.lgeOnlyFlag === "Y" || node.dotcomOnlyFlag === "Y" || node.lgeOnlyYn === "Y",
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

function parseSpecs(content) {
  const specs = {};
  let m;

  if (content.trim().startsWith("{")) {
    try { walkSpecJson(JSON.parse(content), specs); } catch {}
  }

  const nextMatch = content.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextMatch) {
    try { walkSpecJson(JSON.parse(nextMatch[1]), specs); } catch {}
  }

  // 1) dt / dd 구조
  const dlRegex = /<dt[^>]*>([\s\S]*?)<\/dt>\s*<dd[^>]*>([\s\S]*?)<\/dd>/gi;
  while ((m = dlRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v && k.length < 40 && !/고객센터|상담|사업자|대표이사/.test(k)) specs[k] = v;
  }

  // 2) 비교/상세 하이라이트 구조
  const liRegex = /spec-highlight-title[^>]*>([\s\S]*?)<\/strong>[\s\S]*?spec-highlight-value[^>]*>([\s\S]*?)<\/span>/gi;
  while ((m = liRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v) specs[k] = v;
  }

  // 3) tit / txt 구조
  const titRegex = /class=["'][^"']*tit[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|p|strong)>\s*<(?:span|p|div)[^>]*class=["'][^"']*txt[^"']*["'][^>]*>([\s\S]*?)<\/(?:span|p|div)>/gi;
  while ((m = titRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v && k.length < 35 && v.length < 150) specs[k] = v;
  }

  // 4) th / td 테이블 구조
  const trRegex = /<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  while ((m = trRegex.exec(content)) !== null) {
    const k = clean(m[1]);
    const v = clean(m[2]);
    if (k && v && k.length < 40) specs[k] = v;
  }

  return specs;
}

function walkSpecJson(node, out) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach(n => walkSpecJson(n, out));
    return;
  }
  const k = node.specName || node.name || node.title;
  const v = node.specValue || node.value || node.subTitle;
  if (typeof k === "string" && typeof v === "string" && k.length < 40 && v.length < 200) {
    out[clean(k)] = clean(v);
  }
  Object.values(node).forEach(val => walkSpecJson(val, out));
}

async function fetchTextSafe(url) {
  try {
    const r = await fetch(url, { headers: BROWSER_HEADERS });
    return r.ok ? await r.text() : "";
  } catch {
    return "";
  }
}

function findSnippets(source, keyword, maxCount, before, after) {
  if (!source) return [];
  const out = [];
  let idx = 0;
  while (out.length < maxCount && (idx = source.indexOf(keyword, idx)) !== -1) {
    out.push(source.slice(Math.max(0, idx - before), idx + after));
    idx += keyword.length;
  }
  return out;
}

function clean(str) {
  return String(str || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}
