// D1 takes at most 100 bound params a statement, so an id list goes in pieces
export const D1_MAX_PARAMS = 100

export const chunksOf = (items, size = D1_MAX_PARAMS) =>
  Array.from({ length: Math.ceil(items.length / size) }, (_, i) => items.slice(i * size, (i + 1) * size))
