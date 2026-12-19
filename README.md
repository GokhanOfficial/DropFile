# DropFile - Geçici Dosya Paylaşım Platformu

![DropFile Arayüzü](public/preview.png)

DropFile, dosyalarınızı geçici olarak paylaşmanızı sağlayan bir web uygulamasıdır. Dosya tarayıcıdan DropFile sunucusuna gider ve sunucu dosyayı akış halinde **ChaCha20-Poly1305** ile şifreleyerek [tmpfiles.org](https://tmpfiles.org) hizmetine iletir. DropFile, bağlantı ve şifreleme meta verisini `data/` dizininde saklar. İndirme sırasında şifreli kopyayı depolama hizmetinden alıp sunucuda çözer.

## Özellikler

- 🔒 **Sunucu Tarafında Şifreleme** — Dosyalar aktarım sırasında parçalar halinde işlenir. Bu sayede dosya boyutu büyüse de aktarım başına bellek kullanımı düşük ve sınırlı kalır.
- 📦 **Çoklu Dosya Yükleme** — Birden fazla dosyayı seçebilir veya sürükleyip bırakabilirsiniz. Dosyalar sırayla yüklenir ve her biri için ayrı bağlantılar üretilir. Dosya başına sınır 100 MB'dır.
- 📱 **Mobil Uyumlu Arayüz** — Koyu tema ve glassmorphism görünümü mobilde ve masaüstünde çalışır.
- ⏱️ **Bağlantı Süresi** — Bağlantılar 1–48 saat arasında geçerli olabilir. DropFile, seçilen süreyi saniye cinsinden `expire` alanıyla tmpfiles.org'a iletir ve kendi bağlantısının süresini ayrıca uygular. Dosyayı uzakta ne kadar süreyle tutacağını tmpfiles.org belirler.
- 🔗 **Özel Bağlantı** — İsteğe bağlı olarak `/d/<ad>` ve `/f/<ad>` adresleri seçilebilir (3–64 karakter; harf, rakam, `-`, `_`; harf/rakamla başlayıp biter). Yükleme formunda `slug` alanıyla gönderilir; kullanımdaki bir ad `409` ile reddedilir ve süresi dolmuş kaydın adı yeniden kullanılabilir. Uygunluk: `GET /api/slug/<ad>` → `{ valid, available }`. Birden çok dosyada arayüz `ad`, `ad-2`, `ad-3`… üretir. Özel adlar tahmin edilebilir; hassas dosyalarda rastgele bağlantı önerilir.
- 🔗 **İndirme ve Önizleme** — Yükleme tamamlandığında doğrudan indirme ve dosya detaylarını gösteren önizleme bağlantıları sunulur. Tek dosya yüklendiğinde QR kod da gösterilir.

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
└── public/                # HTML, CSS, JS ve statik görseller
```

## Güvenlik ve İşletim

- **Şifreleme ve erişim** — Depolama hizmeti şifreli kopyayı alır. Anahtar ve bağlantı meta verisi `data/` dizininde tutulur. DropFile, indirme isteğinde dosyayı sunucuda çözer. Trafiği HTTPS üzerinden sunmak için Traefik kullanılır.
- **Yük sınırları** — Sunucu, eşzamanlı aktarım sayısını süreç genelinde sınırlar ve istek hızını denetler. Compose yapılandırması ayrıca konteyneri 256 MB bellek, bir CPU ve 100 süreçle sınırlar.
- **Güvenlik başlıkları** — HTML sayfalarında Content Security Policy (CSP) uygulanır. `script-src` içinde `'unsafe-inline'` bulunmaz. Lucide ve QRious sabit CDN dosya yollarından yüklenir ve tarayıcı SHA-384 SRI özetlerini doğrular.
- **Proxy ve sağlık kontrolü** — Compose, `9392` portunu yalnızca `127.0.0.1` adresine açar. Traefik uygulamaya `traefik-proxy` ağı üzerinden ulaşır. `TRUST_PROXY=true` yalnızca güvenilen bir ters proxy arkasında kullanılmalıdır; istemci IP'si yalnızca özel ağdaki eşten gelen `X-Real-IP` başlığından okunur (`X-Forwarded-For` istemci tarafından yazılabildiği için kullanılmaz). Docker sağlık kontrolü `GET /healthz` ile uygulamayı yerelden yoklar.

## Sunucuda Hazır İmajla Çalıştırma

Canlı sunucu GHCR'daki `ghcr.io/gokhanofficial/dropfile:latest` imajını kullanır. GitHub Actions, `main` dalına gelen kod değişikliklerinde imajı derler ve her ayın 1'inde saat 04.00'te (Türkiye saati) taban imajı ve sistem paketlerini tazelemek için önbelleksiz derleme yapar.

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
