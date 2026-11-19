// Función programada de Netlify: vigila que el scraper siga cargando avisos y, si no, envía una
// alerta al webhook (ALERT_WEBHOOK_URL). Se ejecuta cada 6 horas; el umbral y el destino se
// configuran con ALERT_STALE_HOURS y ALERT_WEBHOOK_URL (ver README).
//
// Además pone al día la vista central del agente de Coze (si CENTRAL_DATABASE_URL está configurada): la sincronización normal se
// limita a una por minuto y el último lote de una ingesta puede quedar sin copiar. Es independiente de la alerta: que una falle
// no impide la otra.

import { createNeonDb } from "../../api/db"
import type { ApiEnv } from "../../api/env"
import { sincronizarRespaldo } from "../../api/vistaCentral"
import { runWatchdog } from "../../api/watchdog"

export default async () => {
  const url = process.env.DATABASE_URL
  if (!url) {
    console.error("scraper-watchdog: DATABASE_URL no está configurada")
    return
  }
  const db = createNeonDb(url)
  try {
    const result = await runWatchdog(db, process.env as ApiEnv)
    console.log("scraper-watchdog:", JSON.stringify(result))
  } catch (err) {
    console.error("scraper-watchdog falló:", err)
  }
  const respaldo = await sincronizarRespaldo(db, process.env as ApiEnv)
  if (respaldo !== "desactivada") console.log("scraper-watchdog: vista central:", respaldo)
}

export const config = { schedule: "0 */6 * * *" }
