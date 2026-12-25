# <img src="public/favicon.svg" alt="" width="32" height="32"> DropFile

DropFile, hesap açmadan dosya göndermek isteyenler için dosyaları sunucuda şifreleyip süreli bağlantıyla paylaştıran, kendi sunucunuzda çalışan bir web uygulamasıdır.

![Yükleme ekranı: saklama süresi 24 saat, "yilsonu-sunumu" özel bağlantısı kullanılabilir olarak işaretli, altında dosya bırakma alanı](docs/images/upload.webp)

Dosya tarayıcıdan DropFile sunucusuna gider ve sunucu dosyayı akış halinde **ChaCha20-Poly1305** ile şifreleyerek [tmpfiles.org](https://tmpfiles.org) hizmetine iletir. DropFile, bağlantı ve şifreleme meta verisini `data/` dizininde saklar. İndirme sırasında şifreli kopyayı depolama hizmetinden alıp sunucuda çözer.

## Özellikler

- **Sunucu Tarafında Şifreleme** — Dosyalar aktarım sırasında parçalar halinde işlenir. Bu sayede dosya boyutu büyüse de aktarım başına bellek kullanımı düşük ve sınırlı kalır.
- **Çoklu Dosya Yükleme** — Birden fazla dosyayı seçebilir veya sürükleyip bırakabilirsiniz. Dosyalar sırayla yüklenir ve her biri için ayrı bağlantılar üretilir. Dosya başına sınır 100 MB'dır. Sunucu `429` veya `503` dönerse arayüz `Retry-After` süresi kadar bekleyip aynı dosyayı yeniden gönderir (en çok 5 kez). Yüklenemeyen dosyalar sonuç ekranında nedenleriyle listelenir ve **Tekrar Dene** ile yeniden gönderilir.
- **Mobil Uyumlu Arayüz** — Koyu tema ve glassmorphism görünümü mobilde ve masaüstünde çalışır.
- **Bağlantı Süresi** — Arayüzde 1, 6, 12, 24 (varsayılan) veya 48 saat seçilir; `/api/upload` isteğindeki `expire` alanı 60 saniye ile 48 saat arasındaki değerleri kabul eder. DropFile kendi bağlantısının süresini seçilen değere göre uygular. tmpfiles.org'a ise bu süre 1, 6, 24 veya 48 saatlik bir üst basamağa yuvarlanarak iletilir (örneğin 12 saat için 24 saat). Dosyayı uzakta ne kadar süreyle tutacağını tmpfiles.org belirler.
- **Özel Bağlantı** — İsteğe bağlı olarak `/d/<ad>` ve `/f/<ad>` adresleri seçilebilir (3–64 karakter; harf, rakam, `-`, `_`; harf/rakamla başlayıp biter). Yükleme formunda `slug` alanıyla gönderilir; kullanımdaki bir ad `409` ile reddedilir ve süresi dolmuş kaydın adı yeniden kullanılabilir. Uygunluk: `GET /api/slug/<ad>` → `{ valid, available }`. Birden çok dosyada arayüz `ad`, `ad-2`, `ad-3`… üretir. Özel adlar tahmin edilebilir; hassas dosyalarda rastgele bağlantı önerilir.
- **İndirme ve Önizleme** — Yükleme tamamlandığında doğrudan indirme ve dosya detaylarını gösteren önizleme bağlantıları sunulur. Tek dosya yüklendiğinde doğrudan indirme bağlantısının QR kodu da gösterilir. Süresi dolmuş bir önizleme bağlantısı bunu açıkça söyleyen bir sayfa açar.

## Ekran Görüntüleri

Arayüz Türkçedir ve tek (koyu) temalıdır. Görüntülerdeki dosyalar ve alan adı örnektir.

| Yükleme sürerken | Paylaşım bağlantıları |
| --- | --- |
| ![Üç dosyadan üçüncüsü yükleniyor: ilerleme çubuğu, hız, kalan süre ve iptal düğmesi](docs/images/upload-progress.webp) | ![Yükleme sonucu: doğrudan indirme ve önizleme bağlantıları, kopyalama düğmeleri ve QR kod](docs/images/share-links.webp) |
| Birden çok dosya sırayla yüklenir. | Tek dosyada QR kod da gösterilir. |

| İndirme sayfası | Süresi dolmuş bağlantı |
| --- | --- |
| ![Önizleme sayfası: dosya adı, boyutu, türü, kalan süre ve indirme düğmesi](docs/images/download-page.webp) | ![Süresi Dolmuş sayfası: açıklama ve ana sayfaya dönüş düğmesi](docs/images/expired-link.webp) |
| Alıcının gördüğü önizleme sayfası. | Süre dolduktan sonra aynı bağlantı. |

<p align="center">
  <img src="docs/images/download-phone.webp" alt="390 piksel genişlikte indirme sayfası: dosya bilgileri ve indirme düğmesi alt alta" width="300"><br>
  Dar ekranda indirme sayfası
</p>

## Yerel Kurulum ve Test

Node.js 24 veya 26 ile başlatmak için:

```bash
npm ci
npm test
npm start
```

Uygulama [http://localhost:9392](http://localhost:9392) adresinde açılır. `npm test`, Node.js'in yerleşik test çalıştırıcısını kullanır. GitHub Actions, pull request'lerde ve `main` dalına gelen kod değişikliklerinde testleri iki Node.js sürümünde de çalıştırır.

Geliştirme makinesinde Docker Compose ile çalıştırırken harici `traefik-proxy` ağı mevcut olmalıdır. Bu ağı ilk kez hazırlamak gerekiyorsa `docker network create traefik-proxy` komutunu çalıştırın. Ardından:

```bash
mkdir -p data
sudo chown 1000:1000 data
docker compose up --build -d
```

Compose, `./data` dizinini konteynere bağlar. Konteynerdeki `node` kullanıcısının (UID/GID `1000:1000`) dizine ve mevcut meta veri dosyalarına yazabilmesi gerekir. Başka bir kurulumdan taşınan dosyalarda da bu izinleri kontrol edin.

## Proje Yapısı

```text
.
├── Dockerfile             # Root dışı kullanıcı ve /healthz kontrolü
├── docker-compose.yml     # Yerel port, Traefik ağı ve kaynak sınırları
├── package.json           # Başlatma ve test komutları, busboy bağımlılığı
├── server.js              # HTTP rotaları ve dosya aktarımı
├── lib/                   # Sunucu modülleri
├── test/                  # Node.js testleri
├── data/                  # Kalıcı şifreleme ve bağlantı meta verisi
├── docs/images/           # README ekran görüntüleri
└── public/                # HTML, CSS, JS, statik görseller (preview.png: bağlantı önizleme görseli)
```

## Şifreleme

- Her dosya için rastgele 256 bitlik ayrı bir anahtar üretilir. Dosya 64 KiB'lık parçalara bölünür ve her parça ChaCha20-Poly1305 ile ayrı ayrı şifrelenip doğrulama etiketi alır (dosya biçimi `DF02`, ayrıntı [lib/crypto-stream.js](lib/crypto-stream.js) içinde).
- Parça sırası, son parça işareti ve dosya başlığı doğrulamaya dahildir; değiştirilen, yeri değiştirilen veya kesilen veri indirme sırasında reddedilir.
- Depolama hizmetine dosyanın asıl adı gönderilmez; şifreli kopya rastgele bir adla yüklenir.
- **Uçtan uca şifreleme değildir.** Sunucu dosyanın açık halini yükleme ve indirme sırasında görür. Anahtar, dosya adı, boyutu ve türü `data/<ad>.json` içinde durur; anahtar ayrıca şifrelenmez. `data/` dizinine ve sunucuya erişebilen biri dosyaları çözebilir.
- Eski biçimle (AES-256-GCM) oluşturulmuş kayıtlar hâlâ indirilebilir. Yeni yüklemeler `DF02` kullanır.

## Güvenlik ve İşletim

- **Şifreleme ve erişim** — Depolama hizmeti şifreli kopyayı alır. Anahtar ve bağlantı meta verisi `data/` dizininde tutulur. DropFile, indirme isteğinde dosyayı sunucuda çözer. Trafiği HTTPS üzerinden sunmak için Traefik kullanılır.
- **Yük sınırları** — Sunucu, eşzamanlı aktarım sayısını süreç genelinde sınırlar ve istek hızını denetler. Compose yapılandırması ayrıca konteyneri 256 MB bellek, bir CPU ve 100 süreçle sınırlar.
- **Güvenlik başlıkları** — HTML sayfalarında Content Security Policy (CSP) uygulanır. `script-src` içinde `'unsafe-inline'` bulunmaz. `style-src` için de aynısı geçerlidir. Lucide, QRious ve yazı tipleri `public/vendor/` altından sunulur; sayfalar üçüncü taraflardan hiçbir şey yüklemez. Lisans metinleri aynı dizindedir (QRious: GPL-3.0).
- **Proxy ve sağlık kontrolü** — Compose, `9392` portunu yalnızca `127.0.0.1` adresine açar. Traefik uygulamaya `traefik-proxy` ağı üzerinden ulaşır. `TRUST_PROXY=true` yalnızca güvenilen bir ters proxy arkasında kullanılmalıdır; istemci IP'si yalnızca özel ağdaki eşten gelen `X-Real-IP` başlığından okunur (`X-Forwarded-For` istemci tarafından yazılabildiği için kullanılmaz). Docker sağlık kontrolü `GET /healthz` ile uygulamayı yerelden yoklar. Bu uç nokta `data/` dizinine küçük bir dosya yazıp siler; yazamazsa `503` döner.

- **Özel bağlantı yarışları** — `data/<ad>.json` üzerindeki değişiklikler süreç içi, ad bazlı bir kilitle sıraya girer. Aynı `data/` dizinini birden çok uygulama örneğiyle paylaşmayın.

### Ayarlar (ortam değişkenleri)

| Değişken | Varsayılan | Açıklama |
| --- | --- | --- |
| `REQUEST_TIMEOUT_MS` | `1800000` (30 dk) | Bir isteğin tamamının alınması için üst sınır |
| `UPLOAD_IDLE_TIMEOUT_MS` | `60000` | İstemciden hiç veri gelmezse yüklemeyi `408` ile durdurma süresi |
| `UPLOAD_MIN_BYTES_PER_SEC` | `4096` | En düşük ortalama yükleme hızı; `0` kapatır |
| `UPLOAD_MIN_RATE_WINDOW_MS` | `120000` | Ortalama hızın ölçüldüğü pencere |
| `UPSTREAM_TIMEOUT_MS` | `30000` | Depolama servisini bekleme süresi |
| `RATE_LIMIT_WINDOW_MS` | `900000` (15 dk) | Aşağıdaki IP başına sınırların penceresi |
| `UPLOAD_RATE_LIMIT_MAX` | `20` | Yükleme |
| `DOWNLOAD_RATE_LIMIT_MAX` | `120` | İndirme |
| `LOOKUP_RATE_LIMIT_MAX` | `120` | `/api/slug/<ad>`, `/f/<ad>` ve `HEAD /d/<ad>` toplamı |

Depolama servisinin yavaşlığı istemcinin boşta kalma süresine veya hızına yazılmaz. Öndeki ters proxy'nin istek okuma zaman aşımı daha kısaysa yavaş yüklemeyi önce o keser (Traefik'te giriş noktasının `respondingTimeouts.readTimeout` ayarı).

## Sunucuda Hazır İmajla Çalıştırma

Canlı sunucu GHCR'daki `ghcr.io/gokhanofficial/dropfile:latest` imajını kullanır. GitHub Actions, `main` dalına gelen kod değişikliklerinde imajı derler ve her ayın 1'inde saat 04.00'te (Türkiye saati) taban imajı ve sistem paketlerini tazelemek için önbelleksiz derleme yapar. Testler ve derlenen imajın smoke kontrolü (`.github/scripts/smoke.sh <imaj>`) geçmeden hiçbir etiket basılmaz.

Sunucudaki git dışı `docker-compose.override.yml` dosyası yerel derlemeyi devre dışı bırakır:

```yaml
services:
  dropfile:
    build: !reset null
    image: ghcr.io/gokhanofficial/dropfile:latest
```

Sistem genelindeki Watchtower (`/root/projects/watchtower`) her gün 05.00'te yeni imajı çeker. Hemen yayına almak için `image` iş akışı tamamlandıktan sonra sunucuda çalıştırın:

```bash
docker compose pull && docker compose up -d --no-build
```

Dependabot, minor ve patch sürüm güncellemelerini aylık olarak gruplar. CI ve diğer kontroller başarıyla tamamlandığında güncel Dependabot PR'ı otomatik birleştirilir ve `image` iş akışı başlatılır.
