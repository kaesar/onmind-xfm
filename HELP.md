# OnMind-XFM — Diseño y guía de fachadas y almacenamiento

Este documento reúne el diseño de las fachadas de OnMind-XFM y una guía práctica
para consumirlas. Describe cómo **OnMind-XFM** expone el almacenamiento a dos
tipos de consumidores:

- **Apps / UI**, como **OnMind-OPS**, que usan la API JSON (`/files`, `/config`)
  y la transferencia directa firmada (`/content` en modo `files` o URLs
  prefirmadas de S3 en modo `s3`).
- **Microservicios cliente**, que usan SDKs de protocolo de almacenamiento
  contra las fachadas:
  - `/s3`: subconjunto mínimo de AWS S3 (SDK oficial `@aws-sdk/client-s3`,
    direccionamiento path-style).
  - `/blob`: subconjunto de Azure Blob Storage (SDK oficial
    `@azure/storage-blob`).

Todas las vías comparten los mismos adaptadores de almacenamiento (`files` o
`s3`) y, por tanto, la misma organización de carpetas, metadatos y claves
reservadas.

## Vista general de componentes

```mermaid
flowchart LR
    subgraph CLIENTES["Clientes"]
        UI["OnMind-OPS · UI / app<br/>API JSON + URLs firmadas"]
        MS["Microservicio cliente<br/>SDK S3 o Azure Blob"]
    end

    subgraph XFM["OnMind-XFM · app Hono"]
        API["API JSON<br/>/files · /files/* · /config"]
        CONTENT["Transferencia firmada<br/>/content · modo files"]
        S3F["Fachada S3 mínima<br/>/s3 · SigV4 en Authorization"]
        BLOBF["Fachada Azure Blob<br/>/blob · Shared Key"]
        STORE["storageFromConfig()<br/>adaptador de almacenamiento común"]
        CONTRACT["Contrato común<br/>rutas · listado · cursores · metadatos<br/>reservados .xfm-* ocultos"]

        API --> STORE
        CONTENT --> STORE
        S3F --> STORE
        BLOBF --> STORE
        STORE --- CONTRACT
    end

    subgraph BACKENDS["Almacenamiento físico"]
        FILES["Modo files<br/>XFM_DATA_DIR + XFM_ROOT<br/>archivos y directorios<br/>sidecars .xfm-meta-*"]
        S3B["Modo s3<br/>XFM_S3_BUCKET<br/>claves XFM_S3_PREFIX + XFM_ROOT + path<br/>metadatos nativos S3"]
    end

    UI -->|"x-api-key + JSON"| API
    UI -->|"PUT/GET firmado"| CONTENT
    UI -.->|"URL prefirmada directa<br/>solo en modo s3"| S3B
    MS -->|"protocolo S3 path-style<br/>no usa XFM_API_KEY"| S3F
    MS -->|"protocolo Azure Blob REST<br/>no usa XFM_API_KEY"| BLOBF
    STORE --> FILES
    STORE --> S3B
```

### Puntos clave del diagrama

- **Una sola capa de almacenamiento**: API JSON, `/content`, `/s3` y `/blob`
  trabajan sobre el mismo adaptador (`filesStorage` o `s3Storage`).
- **Buckets y contenedores** de las fachadas son carpetas de primer nivel bajo
  `XFM_ROOT`.
- **Metadatos y content-type** se persisten en el adaptador compartido:
  sidecars `.xfm-meta-*` en modo `files` y metadatos nativos de objeto en modo
  `s3`. Las rutas internas `.xfm-*` quedan ocultas y no son direccionables
  públicamente.
- **Autenticación separada**:
  - API JSON: `x-api-key` cuando `XFM_API_KEY` está configurada.
  - `/content`: firma HMAC propia de la URL.
  - `/blob`: Azure Shared Key (`XFM_BLOB_ACCOUNT` / `XFM_BLOB_KEY`).
  - `/s3`: AWS Signature V4 en cabecera `Authorization` con credenciales
    estáticas (`XFM_S3_FACADE_ACCESS_KEY` / `XFM_S3_FACADE_SECRET_KEY`).
- En modo `s3`, las URLs prefirmadas de la API JSON permiten que el navegador
  hable directamente con el bucket; el resto de operaciones pasa por XFM.

## Secuencia de acceso al almacenamiento

```mermaid
sequenceDiagram
    autonumber
    actor UI as OnMind-OPS (UI)
    participant API as XFM · API JSON y /content
    participant FACH as XFM · fachadas /s3 y /blob
    participant MS as Microservicio cliente
    participant ST as Adaptador de almacenamiento
    participant FS as Backend files
    participant S3 as Backend S3

    rect rgb(238, 245, 255)
        Note over UI,API: Flujo UI — OnMind-OPS
        UI->>API: POST /files/upload-url {path, contentType, size} + x-api-key
        API->>ST: presignPut(path, contentType, size)
        alt Modo files
            ST-->>API: URL firmada hacia /content
            API-->>UI: URL de subida
            UI->>API: PUT /content?sig=... (bytes)
            API->>ST: write(path, stream)
            ST->>FS: archivo + sidecar de metadatos
        else Modo s3
            ST-->>API: URL prefirmada de S3
            API-->>UI: URL de subida
            UI->>S3: PUT directo con URL prefirmada
        end
    end

    rect rgb(240, 255, 244)
        Note over MS,FACH: Flujo microservicio — fachada S3 mínima
        MS->>FACH: PUT /s3/docs/informe.txt (SigV4 + payload hash)
        FACH->>FACH: valida firma, alcance MVP y condiciones
        FACH->>ST: write("docs/informe.txt", body, contentType, metadata)
        alt Modo files
            ST->>FS: archivo + sidecar .xfm-meta-*
        else Modo s3
            ST->>S3: PutObject con ContentType y Metadata
        end
        ST-->>FACH: objeto escrito + ETag
        FACH-->>MS: 200 OK + ETag (XML S3)
    end

    rect rgb(255, 248, 235)
        Note over MS,FACH: Alternativa microservicio — fachada Azure Blob
        MS->>FACH: PUT /blob/docs/informe.txt (Shared Key)
        FACH->>ST: write("docs/informe.txt", ...)
        ST-->>FACH: objeto escrito
        FACH-->>MS: 201 Created
    end
```

## Resumen de superficies

| Superficie | Consumidor típico | Autenticación | Alcance principal |
| --- | --- | --- | --- |
| `/files`, `/files/*`, `/config`, `/health` | OnMind-OPS u otra UI/servicio | `x-api-key` (si `XFM_API_KEY` está definida) | Gestión JSON: listar, stat, carpetas, mover, borrar, generar URLs firmadas |
| `/content` | Navegador/UI en modo `files` | Firma HMAC en query (`XFM_SECRET`) | Subida y descarga directa en modo local |
| URLs prefirmadas de S3 | Navegador/UI en modo `s3` | Firma S3 de corta duración | Transferencia directa navegador ↔ bucket |
| `/s3/...` | Microservicio con SDK S3 | SigV4 en cabecera `Authorization` | MVP: buckets, `ListObjectsV2`, `Put/Get/Head/Copy/DeleteObject`, rangos, `DeleteObjects` |
| `/blob/...` | Microservicio con SDK Azure Blob | Azure Shared Key | Contenedores, blobs, metadatos, rangos, copia y bloques |

## Fachada de protocolo Azure Blob Storage (`/blob`)

El mismo servidor expone un subconjunto pragmático de la API REST de Azure Blob
(versión `2023-11-03`) en `/blob`, respaldado por el mismo adaptador de
almacenamiento `files` o `s3`:

- **Contenedores**: son carpetas de primer nivel bajo `XFM_ROOT` (en modo `s3`
  los objetos viven bajo `XFM_S3_PREFIX/XFM_ROOT/<contenedor>/...`). Los nombres
  siguen las reglas de Azure (3-63 letras minúsculas, dígitos y guiones; sin
  `--`).
- **Blobs**: son archivos dentro de un contenedor; los nombres admiten jerarquía
  mediante `/` usando prefijos y delimitadores.
- **Autenticación**: Azure Shared Key. Configura `XFM_BLOB_ACCOUNT` (por defecto
  `xfm`) y `XFM_BLOB_KEY` (clave de cuenta en base64). `XFM_BLOB_KEY` es
  obligatoria cuando `XFM_ENV` no es `dev`; en desarrollo, una clave vacía
  permite acceso anónimo a `/blob`. La fachada no usa `XFM_API_KEY`.
- **Operaciones**: listar contenedores; crear, borrar y consultar propiedades y
  metadatos de contenedor; listar blobs (prefijo, delimitador, paginación y
  metadatos); `put`, `get`, `head` y `delete` de blobs; lecturas por rango;
  copia de blob (`x-ms-copy-source`); metadatos y propiedades de blob;
  `put block`, `put block list` y `get block list` (staging de bloques).
- **Metadatos y content-type**: se persisten junto a los archivos en modo
  `files` y como metadatos nativos de objeto S3 en modo `s3`. Las claves de
  metadatos se normalizan a minúsculas. El staging de bloques y los sidecars de
  metadatos usan rutas reservadas `.xfm-*`, ocultas en los listados de `/files`
  y `/blob` y rechazadas como rutas públicas.
- **Fuera de alcance**: snapshots, leases, tokens SAS, blobs append/page y copia
  entre cuentas.

Ejemplo con el SDK oficial (`@azure/storage-blob`):

```js
import { BlobServiceClient } from "@azure/storage-blob"

const service = BlobServiceClient.fromConnectionString(
  `DefaultEndpointsProtocol=http;AccountName=xfm;AccountKey=${process.env.XFM_BLOB_KEY};BlobEndpoint=http://localhost:8793/blob;`,
)
const container = service.getContainerClient("docs")
await container.createIfNotExists()
await container.getBlockBlobClient("hello.txt").upload("hello", 5, {
  blobHTTPHeaders: { blobContentType: "text/plain" },
  metadata: { owner: "andrey" },
})
```

Las URLs de contenedor incluyen `/blob` como ruta del endpoint; la fachada
verifica la firma Shared Key contra la ruta real de la petición (`/blob/...`).

## Fachada mínima de protocolo S3 (`/s3`)

El mismo servidor expone un subconjunto pequeño y práctico de la API REST de S3
en `/s3` para servicios que usan el SDK oficial de AWS con direccionamiento
path-style (`forcePathStyle: true`). El alcance es intencionalmente MVP:

- **Buckets**: son carpetas de primer nivel bajo `XFM_ROOT` (en modo `s3`, las
  claves subyacentes están bajo `XFM_S3_PREFIX/XFM_ROOT/<bucket>/...`);
  **objetos**: son archivos dentro de ellos, con claves separadas por `/`.
- **Autenticación**: AWS Signature Version 4 en la cabecera `Authorization` con
  credenciales estáticas por entorno: `XFM_S3_FACADE_ACCESS_KEY` (por defecto
  `xfm`), `XFM_S3_FACADE_SECRET_KEY` (obligatoria cuando `XFM_ENV` no es `dev`;
  en desarrollo, un secreto vacío permite acceso anónimo a `/s3`) y
  `XFM_S3_FACADE_REGION` (por defecto `us-east-1`). `/s3` no usa `XFM_API_KEY`.
- **Operaciones** (con cuerpos de petición en memoria): `ListBuckets`,
  `CreateBucket`, `HeadBucket`, `DeleteBucket`, `ListObjectsV2` (prefijo,
  delimitador, paginación y `start-after`), `PutObject`, `GetObject` (lecturas
  por rango, `If-Match`/`If-None-Match`), `HeadObject`, `DeleteObject`,
  `CopyObject` (`x-amz-copy-source`, copia o reemplazo de metadatos) y
  `DeleteObjects` (`POST ?delete`).
- **Metadatos y content-type**: los guarda el adaptador de almacenamiento
  compartido (sidecars `.xfm-meta-*` en modo `files`, metadatos nativos de
  objeto en modo `s3`). Las claves `.xfm-*` quedan ocultas en los listados y se
  rechazan como rutas públicas.
- **Fuera de alcance** (responden con error XML de S3, normalmente
  `501 NotImplemented`): subidas `aws-chunked`/`STREAMING-*`, multipart uploads,
  autenticación prefirmada en query, `ListObjects` V1, buckets virtual-hosted,
  versionado, ACLs, políticas, tagging y otros subrecursos de bucket. Lo no
  soportado devuelve un error explícito en lugar de simular éxito.

Ejemplo con el SDK oficial (`@aws-sdk/client-s3`):

```js
import {
  CreateBucketCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"

const s3 = new S3Client({
  endpoint: "http://localhost:8793/s3",
  region: "us-east-1",
  forcePathStyle: true,
  credentials: {
    accessKeyId: "xfm",
    secretAccessKey: process.env.XFM_S3_FACADE_SECRET_KEY,
  },
})

await s3.send(new CreateBucketCommand({ Bucket: "docs" }))
await s3.send(
  new PutObjectCommand({
    Bucket: "docs",
    Key: "hello.txt",
    Body: "hello",
    ContentType: "text/plain",
    Metadata: { owner: "andrey" },
  }),
)
const object = await s3.send(
  new GetObjectCommand({ Bucket: "docs", Key: "hello.txt" }),
)
console.log(await object.Body.transformToString())
```

## Variables de entorno relevantes

| Variable | Uso |
| --- | --- |
| `XFM_MODE` | `files` o `s3`; elige el adaptador de la capa de almacenamiento |
| `XFM_ROOT` | Raíz lógica dentro del almacenamiento para todas las superficies |
| `XFM_DATA_DIR` | Directorio base en modo `files` |
| `XFM_S3_BUCKET`, `XFM_S3_PREFIX`, `XFM_S3_REGION`, `XFM_S3_ENDPOINT` | Bucket y prefijo físico en modo `s3` |
| `XFM_BLOB_ACCOUNT`, `XFM_BLOB_KEY` | Credenciales del facade Azure Blob (`/blob`) |
| `XFM_S3_FACADE_ACCESS_KEY`, `XFM_S3_FACADE_SECRET_KEY`, `XFM_S3_FACADE_REGION` | Credenciales SigV4 de la fachada S3 (`/s3`); el secreto es obligatorio fuera de `dev` |
| `XFM_API_KEY`, `XFM_SECRET` | API JSON y firma de `/content` |

Para el detalle de endpoints y la operación de cada modo, ver
[`README.md`](./README.md).
