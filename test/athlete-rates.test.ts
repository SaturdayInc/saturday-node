import { Saturday, type AthleteRates } from '../src';

const originalFetch = global.fetch;
afterEach(() => { global.fetch = originalFetch; });

const athleteRates: AthleteRates = {
  set: ['fluid', 'sodium', 'carbs'], set_by: 'athlete',
  total_carb_g: 240, total_sodium_mg: 2533, total_fluid_ml: 2400,
  carb_g_per_hr: 90, sodium_mg_per_hr: 950, fluid_ml_per_hr: 900,
};
const saturdays = {
  total_carb_g: 190, total_sodium_mg: 2100, total_fluid_ml: 2000,
  carb_g_per_hr: 71, sodium_mg_per_hr: 790, fluid_ml_per_hr: 750, calculated_at: 1737010500,
};

it("reads the athlete's own hourly rates beside Saturday's plan", async () => {
  const answer = (prescription: object) => Response.json({ prescription, safety: {} });
  global.fetch = jest.fn()
    .mockResolvedValueOnce(answer({ ...saturdays, athlete_rates: athleteRates }))
    .mockResolvedValueOnce(answer(saturdays));
  const { activities } = new Saturday({ apiKey: 'sk_test_fake', maxRetries: 0 });

  const { prescription } = await activities.getPrescription('ath_1', 'act_1');
  const rates: AthleteRates | undefined = prescription.athlete_rates;
  expect(rates).toEqual(athleteRates);
  expect(rates?.set.includes('carbs') && rates.carb_g_per_hr).toBe(90);
  expect(prescription.carb_g_per_hr).toBe(71);

  expect((await activities.getPrescription('ath_1', 'act_2')).prescription.athlete_rates).toBeUndefined();
});

it('is read-only', () => {
  const copy = { ...athleteRates } as AthleteRates;
  // @ts-expect-error only the athlete sets a rate, in the Saturday app
  copy.carb_g_per_hr = 60;
  expect(athleteRates.carb_g_per_hr).toBe(90);
});
