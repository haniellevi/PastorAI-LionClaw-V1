import { afterEach, describe, expect, it, vi } from "vitest";

import {
  confirmEvent, createEvent, fetchEvents, fetchUpcomingEvents, ReminderChoiceRequiredError, updateEvent,
} from "./events-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchEvents", () => {
  it("percorre todas as páginas para não esconder eventos futuros após o histórico", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          items: [
            {
              id: "e1",
              titulo: "Evento 1",
              data: "2026-08-10",
              hora: null,
              descricao: null,
              googleEventId: null,
              sincronizado: false,
            },
          ],
          page: 1,
          pageSize: 1,
          total: 2,
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          items: [
            {
              id: "e2",
              titulo: "Evento 2",
              data: "2026-08-12",
              hora: "20:00",
              descricao: null,
              googleEventId: null,
              sincronizado: false,
            },
          ],
          page: 2,
          pageSize: 1,
          total: 2,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchEvents("tok-1", 1);

    expect(result.items.map((item) => item.id)).toEqual(["e1", "e2"]);
    expect(result.total).toBe(2);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "http://localhost:8000/events?page=1&pageSize=1",
      expect.any(Object),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:8000/events?page=2&pageSize=1",
      expect.any(Object),
    );
  });

  it("carrega o read model futuro do dashboard em uma única página", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      Response.json({
        items: [
          {
            id: "e-futuro",
            titulo: "Culto",
            data: "2026-08-12",
            hora: "20:00",
            descricao: null,
            googleEventId: null,
            sincronizado: false,
          },
        ],
        page: 1,
        pageSize: 6,
        total: 31,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchUpcomingEvents(
      "tok-dashboard",
      new Date(2026, 7, 11, 9, 0, 0),
    );

    expect(result.items.map((item) => item.id)).toEqual(["e-futuro"]);
    expect(result.total).toBe(31);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:8000/events?page=1&pageSize=6&fromDate=2026-08-11",
      expect.any(Object),
    );
  });
});

// Texto exato do servidor (routers/events.py, _validate_reminder).
const AVISO_DEPOIS_DO_INICIO = "notificarEm deve ser até o início do evento";
const TEXTO_DO_PAINEL = "O lembrete precisa ser antes do início do evento.";
const recusar = (status: number, detail: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ detail }, { status })));

describe("lembrete guardado que cairia depois do novo início", () => {
  it("ao mudar só a data ou a hora, vira a mesma pergunta do 409", async () => {
    recusar(422, AVISO_DEPOIS_DO_INICIO);
    await expect(updateEvent("tok-1", "e1", { data: "2027-01-10", hora: "19:00" }))
      .rejects.toBeInstanceOf(ReminderChoiceRequiredError);
    recusar(409, { code: "reminder_choice_required", message: "Escolha a antecedência." });
    await expect(updateEvent("tok-1", "e1", { data: "2027-01-10", hora: "19:00" }))
      .rejects.toBeInstanceOf(ReminderChoiceRequiredError);
  });

  it.each([2, null])("se o pedido já levou a escolha (%s), não pergunta de novo e explica em português", async (antecedenciaHoras) => {
    recusar(422, AVISO_DEPOIS_DO_INICIO);
    const falha = await updateEvent("tok-1", "e1", { data: "2027-01-10", antecedenciaHoras }).catch((erro: unknown) => erro);
    expect(falha).not.toBeInstanceOf(ReminderChoiceRequiredError);
    expect(falha).toMatchObject({ status: 422, message: TEXTO_DO_PAINEL });
  });

  it("os outros motivos de 422 continuam com a mensagem deles", async () => {
    recusar(422, "Data ou aviso fora do intervalo suportado");
    const falha = await updateEvent("tok-1", "e1", { data: "9999-12-31" }).catch((erro: unknown) => erro);
    expect(falha).not.toBeInstanceOf(ReminderChoiceRequiredError);
    expect(falha).toMatchObject({ status: 422, message: "Data ou aviso fora do intervalo suportado" });
  });

  it("criar e confirmar evento também não mostram o nome interno do campo", async () => {
    recusar(422, AVISO_DEPOIS_DO_INICIO);
    await expect(createEvent("tok-1", { titulo: "Culto", data: "2027-01-10" })).rejects.toMatchObject({ status: 422, message: TEXTO_DO_PAINEL });
    await expect(confirmEvent("tok-1", "e1", { notificarEm: "2027-01-11T10:00:00Z" })).rejects.toMatchObject({ status: 422, message: TEXTO_DO_PAINEL });
  });
});
