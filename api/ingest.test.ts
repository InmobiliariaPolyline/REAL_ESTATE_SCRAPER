import fs from "node:fs"
import path from "node:path"
import { PGlite } from "@electric-sql/pglite"
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto"
import { beforeAll, describe, expect, it } from "vitest"
import { tipoCanonico } from "../shared/ubicacion"
import { alquilerPorM2, coordenadasDePeru, decodificarEntidades, fotoGrande, guardarAvisos, limpiarDescripcion, normalizarAviso, precioInverosimil, usdCoherente, type Aviso } from "./ingest"
import { DEFAULT_USD_TO_PEN_RATE } from "../shared/constants"

const root = path.resolve(import.meta.dirname, "..")
let pg: PGlite
const db = { query: async (text: string, params: unknown[] = []) => pg.query(text, params) }

const base: Aviso = {
  portal: "urbania",
  codigo: "A-1",
  operacion: "VENTA",
  inmueble: "Departamento",
  titulo: "Depa en Miraflores",
  precio: 375000,
  moneda: "PEN",
  distrito: "Miraflores",
  url: "https://urbania.pe/aviso/A-1",
  imagen: "javascript:alert(1)",
}

beforeAll(async () => {
  pg = new PGlite({ extensions: { pgcrypto } })
  await pg.exec(fs.readFileSync(path.join(root, "db/001_schema.sql"), "utf8"))
  await pg.exec(fs.readFileSync(path.join(root, "db/004_price_history.sql"), "utf8"))
})

describe("normalizarAviso", () => {
  it("genera un id estable y calcula USD con el tipo de cambio", () => {
    const fila = normalizarAviso(base, 3.75)!
    expect(fila.id).toBe("urbania:A-1")
    expect(fila.precio_usd).toBe(100000)
    expect(fila.moneda).toBe("PEN")
  })

  it("conserva el precio en USD y respeta precioUsd si ya viene", () => {
    expect(normalizarAviso({ ...base, moneda: "USD", precio: 90000 })!.precio_usd).toBe(90000)
    expect(normalizarAviso({ ...base, precioUsd: 99000 })!.precio_usd).toBe(99000)
  })

  it("descarta esquemas peligrosos en url e imagen", () => {
    const fila = normalizarAviso(base)!
    expect(fila.imagen).toBeNull()
    expect(fila.url).toBe("https://urbania.pe/aviso/A-1")
  })

  it("rechaza avisos que no se pueden identificar", () => {
    expect(normalizarAviso({ ...base, codigo: "  " })).toBeNull()
    expect(normalizarAviso({ ...base, portal: "otro" as never })).toBeNull()
    expect(normalizarAviso({ ...base, operacion: "TRUEQUE" as never })).toBeNull()
  })

  it("sin precio queda en 0", () => {
    const fila = normalizarAviso({ ...base, precio: undefined })!
    expect(fila.precio).toBe(0)
    expect(fila.precio_usd).toBe(0)
  })
})

describe("guardarAvisos", () => {
  it("inserta y vuelve a ejecutarse sin duplicar, refrescando ultima_vista_en y respetando creado_en", async () => {
    const r1 = await guardarAvisos(db, [base, { ...base, codigo: "A-2" }, { ...base, codigo: "" }], 3.75)
    expect(r1).toEqual({ guardados: 2, descartados: 1 })

    await pg.query("update propiedades set creado_en = now() - interval '5 days', ultima_vista_en = now() - interval '5 days'")
    const antes = (await pg.query<{ creado_en: Date }>("select creado_en from propiedades where id = 'urbania:A-1'")).rows[0]

    await guardarAvisos(db, [{ ...base, titulo: "Depa renovado", precio: 360000 }], 3.75)

    const { rows } = await pg.query<{ n: number; titulo: string; precio: string; fresco: boolean; antiguo: boolean }>(
      `select (select count(*)::int from propiedades) as n, titulo, precio::text,
              ultima_vista_en > now() - interval '1 minute' as fresco,
              creado_en < now() - interval '4 days' as antiguo
         from propiedades where id = 'urbania:A-1'`
    )
    expect(rows[0].n).toBe(2)
    expect(rows[0].titulo).toBe("Depa renovado")
    expect(Number(rows[0].precio)).toBe(360000)
    expect(rows[0].fresco).toBe(true)
    expect(rows[0].antiguo).toBe(true)
    expect(antes.creado_en).toBeTruthy()
  })

  it("el cambio de precio queda en el historial", async () => {
    const { rows } = await pg.query<{ n: number }>("select count(*)::int as n from propiedades_precios where propiedad_id = 'urbania:A-1'")
    expect(rows[0].n).toBeGreaterThanOrEqual(2)
  })

  it("un aviso repetido en la misma corrida se guarda una vez", async () => {
    const r = await guardarAvisos(db, [{ ...base, codigo: "D-1" }, { ...base, codigo: "D-1", titulo: "último" }])
    expect(r.guardados).toBe(1)
    const { rows } = await pg.query<{ titulo: string }>("select titulo from propiedades where id = 'urbania:D-1'")
    expect(rows[0].titulo).toBe("último")
  })

  it("procesa lotes grandes", async () => {
    const muchos = Array.from({ length: 450 }, (_, i) => ({ ...base, codigo: `L-${i}`, precio: 1000 + i }))
    expect((await guardarAvisos(db, muchos)).guardados).toBe(450)
  })
})

describe("fotos del aviso", () => {
  const base = { portal: "urbania", codigo: "F1", operacion: "VENTA", inmueble: "Casa" } as const

  it("la portada va primero, sin repetir, solo http(s) y hasta 20", () => {
    const fotos = Array.from({ length: 30 }, (_, i) => `https://img/${i}.jpg`)
    const fila = normalizarAviso({ ...base, imagen: "https://img/5.jpg", imagenes: ["javascript:alert(1)", ...fotos] })!
    expect(fila.imagen).toBe("https://img/5.jpg")
    expect(fila.imagenes).toHaveLength(20)
    expect(fila.imagenes[0]).toBe("https://img/5.jpg")
    expect(new Set(fila.imagenes).size).toBe(20)
    expect(fila.imagenes.every(u => u.startsWith("https://"))).toBe(true)
  })

  it("sin lista usa solo la portada; sin nada queda vacío", () => {
    expect(normalizarAviso({ ...base, imagen: "https://img/a.jpg" })!.imagenes).toEqual(["https://img/a.jpg"])
    expect(normalizarAviso(base)).toMatchObject({ imagen: null, imagenes: [] })
  })
})

describe("calidad de los datos al guardar", () => {
  const base = { portal: "adondevivir", codigo: "Q1", operacion: "ALQUILER", inmueble: "Departamento" } as const

  it("decodifica entidades HTML del título", () => {
    expect(decodificarEntidades("Depa de 42 m&sup2; &amp; cochera &#39;full&#39; &#x41;")).toBe("Depa de 42 m² & cochera 'full' A")
    expect(decodificarEntidades("&noexiste; sigue")).toBe("&noexiste; sigue")
    expect(normalizarAviso({ ...base, titulo: "Moderno 40 m&sup2;" })!.titulo).toBe("Moderno 40 m²")
  })

  it("pide la foto grande a los portales Navent y no toca otras", () => {
    expect(fotoGrande("https://img10.naventcdn.com/avisos/111/01/50/56/08/68/360x266/1620828125.jpg?rapc=x")).toBe(
      "https://img10.naventcdn.com/avisos/111/01/50/56/08/68/720x532/1620828125.jpg?rapc=x"
    )
    expect(fotoGrande("https://otro.com/360x266/a.jpg")).toBe("https://otro.com/360x266/a.jpg")
    expect(normalizarAviso({ ...base, imagen: "https://img10.naventcdn.com/a/360x266/1.jpg" })!.imagen).toContain("/720x532/")
  })

  it("descarta un precio en dólares que no cuadra con el publicado y lo recalcula", () => {
    // Caso real: alquiler de S/ 1 199 con price_usd = 357 000.
    const fila = normalizarAviso({ ...base, precio: 1199, moneda: "PEN", precioUsd: 357000 }, 3.75)!
    expect(fila.precio_usd).toBeCloseTo(319.73, 1)
    // Uno coherente se respeta tal cual.
    expect(normalizarAviso({ ...base, precio: 1199, moneda: "PEN", precioUsd: 350 }, 3.75)!.precio_usd).toBe(350)
    expect(usdCoherente(1000, "USD", 1010, 3.75)).toBe(1010)
    expect(usdCoherente(1000, "USD", 5000, 3.75)).toBe(0)
  })
})

describe("datos extra del aviso (db/009)", () => {
  const base = { portal: "urbania", codigo: "D1", operacion: "VENTA", inmueble: "Casa" } as const

  it("limpia la descripción: sin HTML, con entidades decodificadas y espacios normalizados", () => {
    expect(limpiarDescripcion("<p>Casa&nbsp;linda</p><br/>Cerca de <b>todo</b> &amp; m&sup2;")).toBe("Casa linda\nCerca de todo & m²")
    expect(limpiarDescripcion("   ")).toBeNull()
    expect(limpiarDescripcion(undefined)).toBeNull()
    expect(limpiarDescripcion("x".repeat(9000))).toHaveLength(4000)
  })

  it("normaliza dirección, cochera, antigüedad, anunciante, coordenadas y mantenimiento", () => {
    const f = normalizarAviso({
      ...base, descripcion: "Bonita", direccion: "  Av. Perú 123  ", estacionamientos: "2", antiguedad: "5 años", publicador: "Inmobiliaria X",
      latitud: -12.1, longitud: -77.03, mantenimiento: 150,
    })!
    expect(f).toMatchObject({ descripcion: "Bonita", direccion: "Av. Perú 123", estacionamientos: "2", antiguedad: "5 años", publicador: "Inmobiliaria X", latitud: -12.1, longitud: -77.03, mantenimiento: 150 })
  })

  it("descarta coordenadas imposibles y mantenimiento no positivo", () => {
    const f = normalizarAviso({ ...base, latitud: 999, longitud: -500, mantenimiento: -3 })!
    expect(f).toMatchObject({ latitud: null, longitud: null, mantenimiento: null, descripcion: null, direccion: null })
  })

  it("si la base no tiene las columnas nuevas, guarda igual con menos columnas", async () => {
    const consultas: string[] = []
    const db = {
      query: async (text: string) => {
        consultas.push(text)
        if (text.includes("descripcion")) throw new Error('column "descripcion" of relation "propiedades" does not exist')
        if (text.includes("imagenes")) throw new Error('column "imagenes" of relation "propiedades" does not exist')
      },
    }
    const r = await guardarAvisos(db, [{ ...base, codigo: "D2", descripcion: "x", imagenes: ["https://a/1.jpg"] }])
    expect(r.guardados).toBe(1)
    expect(consultas).toHaveLength(5) // completa, sin proyectos (014), sin ubicación, sin detalles y, por último, sin fotos
    expect(consultas[4]).not.toContain("imagenes")
    expect(consultas[4]).not.toContain("descripcion")
    expect(consultas[4]).not.toContain("departamento")
    expect(consultas[4]).not.toContain("precio_max")
    expect(consultas[4]).toContain("titulo")
  })

  it("sin la migración 014 el aviso se guarda igual, sin el «Hasta» ni las tipologías", async () => {
    const consultas: string[] = []
    const db = {
      query: async (text: string) => {
        consultas.push(text)
        if (text.includes("precio_max")) throw new Error('column "precio_max" of relation "propiedades" does not exist')
      },
    }
    const proyecto = { ...base, codigo: "proyecto-x", inmueble: "Proyecto", unidades: [{ dormitorios: 1, area: 50, precio: 100000 }, { dormitorios: 2, area: 70, precio: 150000 }] }
    const r = await guardarAvisos(db, [proyecto])
    expect(r.guardados).toBe(1)
    expect(consultas).toHaveLength(2)
    expect(consultas[1]).not.toContain("unidades")
    expect(consultas[1]).toContain("dormitorios")
  })

  it("un error que no es de columnas faltantes se propaga", async () => {
    const db = { query: async () => { throw new Error("connection reset") } }
    await expect(guardarAvisos(db, [{ ...base, codigo: "D3" }])).rejects.toThrow("connection reset")
  })
})

describe("ubicación del aviso", () => {
  const base = { portal: "urbania", codigo: "L1", operacion: "VENTA", inmueble: "Casa" } as const

  it("un distrito de Lima da su departamento y provincia, y se escribe con su nombre oficial", () => {
    expect(normalizarAviso({ ...base, distrito: "SANTIAGO DE SURCO" })).toMatchObject({ distrito: "Santiago de Surco", departamento: "Lima", provincia: "Lima" })
    expect(normalizarAviso({ ...base, distrito: "ventanilla" })).toMatchObject({ departamento: "Callao", provincia: "Callao" })
  })

  it("lo que entrega la fuente manda sobre la deducción", () => {
    expect(normalizarAviso({ ...base, distrito: "Cayma", departamento: "AREQUIPA", provincia: "arequipa" })).toMatchObject({ distrito: "Cayma", departamento: "Arequipa", provincia: "Arequipa" })
  })

  it("fuera de Lima y sin datos no se inventa nada", () => {
    expect(normalizarAviso({ ...base, distrito: "Cayma" })).toMatchObject({ departamento: null, provincia: null })
    expect(normalizarAviso(base)).toMatchObject({ distrito: null, departamento: null, provincia: null })
  })
})

describe("datos que no cuadran", () => {
  it("las coordenadas 0,0 o fuera de Perú se guardan vacías", () => {
    expect(coordenadasDePeru(-12.05, -77.04)).toEqual({ latitud: -12.05, longitud: -77.04 })
    expect(coordenadasDePeru(0, 0)).toEqual({ latitud: null, longitud: null })
    expect(coordenadasDePeru(40.4, -3.7)).toEqual({ latitud: null, longitud: null })
    expect(coordenadasDePeru(-12.05, undefined)).toEqual({ latitud: null, longitud: null })
    const fila = normalizarAviso({ ...base, latitud: 0, longitud: 0 })!
    expect(fila.latitud).toBeNull()
    expect(fila.longitud).toBeNull()
  })

  it("detecta precios que son un error de tipeo y los deja sin precio", () => {
    expect(precioInverosimil("VENTA", 145, 85)).toBe(true) // venta de US$ 145
    expect(precioInverosimil("VENTA", 1_500_000_000, 600)).toBe(true) // US$ 1 500 millones
    expect(precioInverosimil("VENTA", 211_866_870, 137)).toBe(true) // US$ 1,5 millones por m²
    expect(precioInverosimil("VENTA", 250_000, 80)).toBe(false)
    expect(precioInverosimil("VENTA", 7922, 300)).toBe(false) // terreno barato pero posible
    expect(precioInverosimil("ALQUILER", 1300, 232)).toBe(false)
    expect(precioInverosimil("ALQUILER", 900_000, undefined)).toBe(true)
    expect(precioInverosimil("VENTA", 0, 50)).toBe(false) // sin precio no hay nada que descartar
    const fila = normalizarAviso({ ...base, precio: 145, moneda: "USD", area: "85 m2" })!
    expect(fila.precio).toBe(0)
    expect(fila.precio_usd).toBe(0)
    expect(normalizarAviso({ ...base, precio: 375000, area: "85 m2" })!.precio).toBe(375000)
  })
})

describe("alquiler de oficinas, locales y galpones publicado por m²", () => {
  const oficina: Aviso = { ...base, operacion: "ALQUILER", inmueble: "Oficina", titulo: "Alquiler de oficina en San Isidro", precio: 46, moneda: "PEN", area: "1500 m2" }
  const usd = (pen: number) => Math.round((pen / DEFAULT_USD_TO_PEN_RATE) * 100) / 100

  it("reconoce el caso: tipo comercial, área razonable y «alquiler» imposible como total mensual", () => {
    expect(alquilerPorM2("ALQUILER", "Oficina", 12, 92)).toBe(true) // S/ 41 por m², caso real
    expect(alquilerPorM2("ALQUILER", "Local comercial", 31, 172)).toBe(true)
    expect(alquilerPorM2("ALQUILER", "Local industrial", 6, 1000)).toBe(true)
    expect(alquilerPorM2("ALQUILER", "Oficina", 79.99, 100)).toBe(true)
    expect(alquilerPorM2("ALQUILER", "Oficina", 80, 100)).toBe(false) // el límite es estricto
    expect(alquilerPorM2("ALQUILER", "Oficina", 1300, 90)).toBe(false) // alquiler normal
    expect(alquilerPorM2("ALQUILER", "Oficina", 12, 30)).toBe(true)
    expect(alquilerPorM2("ALQUILER", "Oficina", 12, 29.9)).toBe(false) // área muy pequeña: no se arriesga
    expect(alquilerPorM2("ALQUILER", "Oficina", 12, undefined)).toBe(false) // sin área no hay con qué multiplicar
    expect(alquilerPorM2("ALQUILER", "Oficina", 0, 92)).toBe(false) // sin precio
    expect(alquilerPorM2("ALQUILER", "Departamento", 12, 92)).toBe(false) // otros tipos no se tocan
    expect(alquilerPorM2("ALQUILER", "Habitación", 8, 20)).toBe(false)
    expect(alquilerPorM2("VENTA", "Oficina", 12, 92)).toBe(false) // solo alquileres
  })

  it("guarda el total mensual (precio × área) en soles y en dólares", () => {
    const f = normalizarAviso(oficina)!
    expect(f.precio).toBe(69000)
    expect(f.precio_usd).toBe(usd(69000))
    expect(f.moneda).toBe("PEN")
    expect(f.area).toBe("1500 m2")
    const enDolares = normalizarAviso({ ...oficina, precio: 15, moneda: "USD", area: "200 m2" })!
    expect(enDolares.precio).toBe(3000)
    expect(enDolares.precio_usd).toBe(3000)
    expect(normalizarAviso({ ...oficina, precio: 41, area: "92.50 m2" })!.precio).toBe(3792.5)
  })

  it("no toca un alquiler normal ni otros tipos de inmueble", () => {
    expect(normalizarAviso({ ...oficina, precio: 6000, area: "92 m2" })!.precio).toBe(6000)
    // (el título también cuenta para deducir el tipo, por eso se cambia)
    expect(normalizarAviso({ ...oficina, inmueble: "Departamento", titulo: "Departamento amoblado en San Isidro", precio: 41, area: "92 m2" })!.precio).toBe(41)
    expect(normalizarAviso({ ...oficina, operacion: "VENTA", precio: 41000, area: "92 m2" })!.precio).toBe(41000)
    expect(normalizarAviso({ ...oficina, area: undefined })!.precio).toBe(46) // sin área se deja como llegó
  })

  it("si el total sigue siendo absurdo, se descarta como cualquier precio inverosímil", () => {
    const f = normalizarAviso({ ...oficina, precio: 70, moneda: "USD", area: "3000 m2" })! // US$ 210 mil al mes
    expect(f.precio).toBe(0)
    expect(f.precio_usd).toBe(0)
  })

  it("es estable: el mismo aviso da siempre el mismo precio", () => {
    expect(normalizarAviso(oficina)!.precio).toBe(normalizarAviso({ ...oficina })!.precio)
  })
})

describe("tipo de inmueble", () => {
  it("unifica variantes de escritura con el nombre oficial", () => {
    expect(tipoCanonico("Local Comercial")).toBe("Local comercial")
    expect(tipoCanonico("local comercial")).toBe("Local comercial")
    expect(tipoCanonico("Locales comerciales")).toBe("Local comercial")
    expect(tipoCanonico("Local industrial o galpón")).toBe("Local industrial")
    expect(tipoCanonico("DEPARTAMENTO")).toBe("Departamento")
    expect(tipoCanonico("Habitaciones")).toBe("Habitación")
    expect(tipoCanonico("Otro")).toBe("Otros")
    expect(tipoCanonico("  Penthouse ")).toBe("Penthouse") // lo desconocido se conserva
    expect(normalizarAviso({ ...base, inmueble: "Local Comercial", titulo: "Local en Surco" })!.inmueble).toBe("Local comercial")
    // El título corrige un tipo mal publicado por el portal.
    expect(normalizarAviso({ ...base, inmueble: "Casa", titulo: "Terreno - La Molina" })!.inmueble).toBe("Terreno")
  })
})

describe("ubicación coherente", () => {
  it("el Callao publicado como «Lima» se guarda en el departamento del Callao", () => {
    const f = normalizarAviso({ ...base, distrito: "Callao", departamento: "Lima", provincia: "Callao" })!
    expect(f).toMatchObject({ distrito: "Callao", departamento: "Callao", provincia: "Callao" })
    expect(normalizarAviso({ ...base, distrito: "Ventanilla", departamento: "Lima", provincia: "Lima" })).toMatchObject({ departamento: "Callao", provincia: "Callao" })
  })

  it("una provincia única fija el departamento, y un distrito homónimo de otro departamento se respeta", () => {
    expect(normalizarAviso({ ...base, distrito: "Camaná", departamento: "Lima", provincia: "Camaná" })).toMatchObject({ departamento: "Arequipa" })
    expect(normalizarAviso({ ...base, distrito: "La Victoria", departamento: "Lambayeque", provincia: "Chiclayo" })).toMatchObject({ departamento: "Lambayeque", provincia: "Chiclayo" })
  })
})

