import { FlashConfig } from "./flash.config";
import { FlashService, FlashApiError } from "./flash.service";

const cfg = {
  settings: {
    baseUrl: "https://beta-api.useflash.app",
    clientId: "test-id",
    clientSecret: "test-secret",
    integrationId: "123",
    validity: 3600,
  },
} as FlashConfig;

const order = {
  id: "flash-id",
  aggregatorOrderId: "local-id",
  amountCents: 1000,
  status: "pending",
};
const response = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

describe("Flash HTTP adapter", () => {
  afterEach(() => jest.restoreAllMocks());
  it("shares token refresh across concurrent requests and sends the documented order body", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockImplementation(async (url, init) => {
        if (String(url).endsWith("/auth/token")) {
          expect(init.headers["Authorization"]).toBe(
            `Basic ${Buffer.from("test-id:test-secret").toString("base64")}`,
          );
          return response({ access_token: "test-token", expires_in: 86400 });
        }
        expect(init.headers["Authorization"]).toBe("Bearer test-token");
        if (init.method === "POST")
          expect(JSON.parse(init.body as string)).toMatchObject({
            integrationId: 123,
            aggregatorOrderId: "local-id",
            amountCents: 1000,
            webEnabled: true,
          });
        return response({ order });
      });

    const service = new FlashService(cfg);

    await Promise.all([
      service.getOrder("local-id"),
      service.createOrder({
        id: "local-id",
        documentId: 1,
        amountCents: 1000,
        currency: "EGP",
        phone: "+201000000000",
      }),
    ]);
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/auth/token"),
      ),
    ).toHaveLength(1);
  });
  it("refreshes once on 401 and does not swallow other lookup errors", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(
        response({ access_token: "expired", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(response({}, 401))
      .mockResolvedValueOnce(
        response({ access_token: "fresh", expires_in: 86400 }),
      )
      .mockResolvedValueOnce(response({ order }))
      .mockResolvedValueOnce(
        response({ error: { code: "ORDER_NOT_FOUND" } }, 400),
      )
      .mockResolvedValueOnce(response({}, 500));
    const service = new FlashService(cfg);
    expect(await service.getOrder("local-id")).toEqual(order);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await service.getOrder("absent")).toBeNull();
    await expect(service.getOrder("broken")).rejects.toBeInstanceOf(
      FlashApiError,
    );
  });
});
