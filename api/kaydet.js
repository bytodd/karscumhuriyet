// Vercel Serverless Function — Yönetim Panelinden GitHub'a Doğrudan Canlı Görsel & Veri Yayınlama
// Gerekli Vercel Environment Variables:
//   - ADMIN_SIFRE   : Yönetim paneli şifresi (api/giris.js ile aynı)
//   - GITHUB_TOKEN  : GitHub Personal Access Token (Contents: Read & Write yetkili)
// İsteğe Bağlı:
//   - GITHUB_REPO   : Varsayılan "bytodd/karscumhuriyet"
//   - GITHUB_BRANCH : Varsayılan "main"

const DEFAULT_REPO = "bytodd/karscumhuriyet";
const DEFAULT_BRANCH = "main";

// Güvenli GitHub REST API istek yardımcısı
async function githubRequest(path, token, options = {}) {
  const url = `https://api.github.com${path}`;
  const resp = await fetch(url, {
    method: options.method || "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "KarsCumhuriyetOteli-Admin",
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    body: options.body ? JSON.stringify(options.body) : undefined
  });

  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const errMsg = data && data.message ? data.message : `GitHub API Hatası (${resp.status})`;
    const error = new Error(errMsg);
    error.status = resp.status;
    throw error;
  }
  return data;
}

// Görsel dosya yolunu güvenlik açısından doğrula (yalnızca gorseller/ klasörü)
function validateImagePath(rawPath) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const cleaned = rawPath.trim().replace(/^\/+/, "");
  if (!/^gorseller\/[a-zA-Z0-9._-]+$/.test(cleaned)) return null;
  if (cleaned.includes("..")) return null;
  return cleaned;
}

module.exports = async function handler(req, res) {
  // Sadece POST isteklerine izin ver
  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, mesaj: "Geçersiz istek yöntemi." });
  }

  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const { sifre, islem } = body;

    // 1. Yönetici şifresi doğrulaması
    const adminSifre = process.env.ADMIN_SIFRE;
    if (!adminSifre) {
      return res.status(500).json({
        ok: false,
        mesaj: "Vercel Environment Variables ayarında ADMIN_SIFRE tanımlı değil."
      });
    }
    if (!sifre || sifre !== adminSifre) {
      return res.status(401).json({
        ok: false,
        mesaj: "Yönetici yetkisi doğrulanamadı. Lütfen panelden çıkıp tekrar giriş yapın."
      });
    }

    // 2. GitHub Token doğrulaması
    const githubToken = process.env.GITHUB_TOKEN;
    if (!githubToken) {
      return res.status(500).json({
        ok: false,
        mesaj: "Vercel ayarlarında GITHUB_TOKEN tanımlı değil. GitHub Token ekleyip Redeploy yaptıktan sonra canlı yayın aktif olur."
      });
    }

    const repo = (process.env.GITHUB_REPO || DEFAULT_REPO).trim();
    const branch = (process.env.GITHUB_BRANCH || DEFAULT_BRANCH).trim();

    // İŞLEM A: Tek bir sıkıştırılmış görseli Git Blob olarak yükle (henüz commit oluşturmaz)
    if (islem === "blob") {
      const safePath = validateImagePath(body.yol);
      const base64Content = typeof body.icerikBase64 === "string" ? body.icerikBase64.trim() : "";

      if (!safePath || !base64Content) {
        return res.status(400).json({ ok: false, mesaj: "Geçersiz görsel yolu veya içeriği." });
      }

      const blobRes = await githubRequest(`/repos/${repo}/git/blobs`, githubToken, {
        method: "POST",
        body: {
          content: base64Content,
          encoding: "base64"
        }
      });

      return res.status(200).json({
        ok: true,
        yol: safePath,
        sha: blobRes.sha
      });
    }

    // İŞLEM B: Yüklenen tüm görselleri + veri.json dosyasını tek commit ile canlıya gönder
    if (islem === "yayinla") {
      const veri = body.veri;
      const dosyalar = Array.isArray(body.dosyalar) ? body.dosyalar : [];

      if (!veri || typeof veri !== "object") {
        return res.status(400).json({ ok: false, mesaj: "Yayınlanacak site verisi eksik." });
      }

      // 1. Mevcut branch son commit SHA'sını al
      const refData = await githubRequest(`/repos/${repo}/git/ref/heads/${encodeURIComponent(branch)}`, githubToken);
      const latestCommitSha = refData.object && refData.object.sha;
      if (!latestCommitSha) {
        throw new Error("GitHub dal (branch) bilgisi okunamadı.");
      }

      // 2. Son commit'in tree SHA'sını al
      const commitData = await githubRequest(`/repos/${repo}/git/commits/${latestCommitSha}`, githubToken);
      const baseTreeSha = commitData.tree && commitData.tree.sha;

      // 3. veri.json içeriğini UTF-8 blob olarak kaydet
      const veriJsonText = JSON.stringify(veri, null, 2);
      const veriBlob = await githubRequest(`/repos/${repo}/git/blobs`, githubToken, {
        method: "POST",
        body: {
          content: veriJsonText,
          encoding: "utf-8"
        }
      });

      // 4. Tüm yeni görseller + veri.json için yeni Git ağacı (tree) oluştur
      const treeEntries = [];
      for (const item of dosyalar) {
        const safePath = validateImagePath(item && item.yol);
        if (safePath && item && typeof item.sha === "string" && item.sha.length >= 20) {
          treeEntries.push({
            path: safePath,
            mode: "100644",
            type: "blob",
            sha: item.sha
          });
        }
      }
      treeEntries.push({
        path: "veri.json",
        mode: "100644",
        type: "blob",
        sha: veriBlob.sha
      });

      const newTree = await githubRequest(`/repos/${repo}/git/trees`, githubToken, {
        method: "POST",
        body: {
          base_tree: baseTreeSha,
          tree: treeEntries
        }
      });

      // 5. Tek bir temiz commit oluştur
      const commitMessage =
        typeof body.mesaj === "string" && body.mesaj.trim()
          ? body.mesaj.trim()
          : `Yönetim panelinden canlı güncelleme (${dosyalar.length} yeni görsel)`;

      const newCommit = await githubRequest(`/repos/${repo}/git/commits`, githubToken, {
        method: "POST",
        body: {
          message: commitMessage,
          tree: newTree.sha,
          parents: [latestCommitSha]
        }
      });

      // 6. Branch referansını yeni commit'e ilerlet (Vercel otomatik yayını başlatır)
      await githubRequest(`/repos/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, githubToken, {
        method: "PATCH",
        body: {
          sha: newCommit.sha,
          force: false
        }
      });

      return res.status(200).json({
        ok: true,
        commitSha: newCommit.sha,
        yuklenenGorselSayisi: dosyalar.length
      });
    }

    return res.status(400).json({ ok: false, mesaj: "Bilinmeyen işlem türü." });
  } catch (error) {
    const status = error && error.status === 401 ? 401 : error && error.status === 403 ? 403 : 500;
    let aciklama = error && error.message ? error.message : "Sunucu hatası oluştu.";
    if (status === 401 || status === 403) {
      aciklama = `GitHub yetki hatası (${aciklama}). GITHUB_TOKEN değerinin ilgili depoda 'Contents: Read and write' yetkisine sahip olduğundan emin olun.`;
    }
    return res.status(status).json({ ok: false, mesaj: aciklama });
  }
};

module.exports.config = {
  api: {
    bodyParser: {
      sizeLimit: "4mb"
    }
  }
};
