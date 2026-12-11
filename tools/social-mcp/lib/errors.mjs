// Общий тип ошибки MCP-сервера: код вместо свободного текста, чтобы вызывающая
// сторона могла отличить ошибку конфигурации от сетевой.
//
// Вынесен из api.mjs в отдельный модуль, потому что транспорт (transport.mjs)
// тоже бросает SocialError, а импорт api.mjs из транспорта создал бы цикл.
export class SocialError extends Error {
  constructor(code, detail) {
    super(code)
    this.code = code
    this.detail = detail ?? null
  }
}
