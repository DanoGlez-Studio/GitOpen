import type { Same } from "..";
import type { sync as spanish } from "../es/sync";

export const sync: Same<typeof spanish> = {
  percent: "{phase}: {percent}%",
  count: "{phase}: {n}",
  enumerating: "Procurando objetos",
  counting: "Contando objetos",
  compressing: "Comprimindo objetos",
  receiving: "Recebendo objetos",
  resolving: "Resolvendo deltas",
  unpacking: "Descompactando objetos",
  writing: "Enviando objetos",
  checking: "Verificando objetos",
  updating: "Gravando arquivos",
  filtering: "Filtrando conteúdo",
  lfsDownloading: "Baixando do Git LFS",
  lfsUploading: "Enviando para o Git LFS",

  cancel: "Cancelar",
  cancelling: "Cancelando…",
  cancelled: "Operação cancelada",
  fetchCancelled: "Fetch cancelado",
  pullCancelled: "Pull cancelado",
  pullCancelledText: "Seu branch está como estava.",
  pushCancelled: "Push cancelado",
  checkingPush: "Verificando se o remoto recebeu…",
  pushArrived: "O remoto já tinha recebido: {target} tem seus commits.",
  pushNotArrived: "Por enquanto, {target} não tem seus commits.",
  pushUnknown: "O remoto pode já ter recebido, e não foi possível verificar. Faça fetch para saber.",
  mayHaveArrived: "O remoto pode já ter recebido",
  cloneCancelled: "Clonagem cancelada. O que tinha sido baixado foi excluído.",
  cloneFailed: "Não foi possível clonar",

  notifications: "Notificações",
  notifyWhenDone: "Notificar quando uma operação terminar com o GitOpen em segundo plano",
};
