import type { Same } from "..";
import type { history as spanish } from "../es/history";

export const history: Same<typeof spanish> = {
  // Graph
  loading: "Procurando o commit no histórico…",
  loadFailed: "Não foi possível ler mais histórico",
  retry: "Tentar novamente",
  jumpFailed: "Não foi possível ir para o commit",
  notShown: "Esse commit não está nos branches exibidos",

  // Filter by branch
  hide: "Ocultar do grafo",
  show: "Mostrar no grafo",
  onlyThis: "Mostrar somente este branch",
  showAndGo: "Mostrar todos e ir",
  showAll: "Mostrar todos",
  onlyShown: { one: "Mostrando somente o branch {names}", other: "Mostrando somente os branches {names}" },
  hiddenNow: { one: "Branch oculto: {names}", other: "Branches ocultos: {names}" },

  // Search
  searchAll: "Buscar em todo o histórico",
  loadedOnly: "Entre os {count} commits carregados. Para buscar em todos, use o botão de filtro.",
  message: "Mensagem",
  author: "Autor",
  authorHint: "Nome ou e-mail",
  since: "De",
  until: "Até",
  file: "Arquivo ou pasta",
  fileHint: "src/app.ts ou *.css",
  text: "Texto adicionado ou removido",
  regex: "Expressão regular",
  search: "Buscar",
  cancel: "Cancelar",
  clear: "Limpar",
  start: "Busque em todos os commits",
  startHint: "Preencha um ou mais campos: aparecem os commits que correspondem a todos eles.",
  searching: "Buscando…",
  found: { one: "{n} commit", other: "{n} commits" },
  foundSoFar: { one: "{n} commit até agora…", other: "{n} commits até agora…" },
  stopped: { one: "Busca cancelada com {n} commit", other: "Busca cancelada com {n} commits" },
  nothing: "Nenhum commit corresponde",
  nothingHint: "Tente com menos campos ou com um texto mais curto.",
  failed: "Não foi possível buscar",
  results: "Resultados da busca",
  openHint: "Clique duas vezes ou pressione Enter para ver no grafo",
};
