import { Elysia, t } from "elysia";
import { checkUniversitiMalayaZone } from "../services/geofence";

export const geofenceRoutes = new Elysia()
  .get(
    "/geofence/um",
    ({ query, set }) => {
      try {
        return checkUniversitiMalayaZone(Number(query.lat), Number(query.lng));
      } catch (err: unknown) {
        set.status = 400;
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    { query: t.Object({ lat: t.String(), lng: t.String() }) }
  )
  .post(
    "/geofence/um",
    ({ body, set }) => {
      try {
        return checkUniversitiMalayaZone(body.latitude, body.longitude);
      } catch (err: unknown) {
        set.status = 400;
        return { error: err instanceof Error ? err.message : String(err) };
      }
    },
    { body: t.Object({ latitude: t.Number(), longitude: t.Number() }) }
  );
