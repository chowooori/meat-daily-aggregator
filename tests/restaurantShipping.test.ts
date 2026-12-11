import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import {
  applyRestaurantOrders,
  buildShippingRows,
  cleanAliases,
  findRestaurant,
  restaurantOrdersInSync,
  shippingFromRestaurantOrders,
  buildShippingWorkbook,
  cleanRestaurantProfiles,
  cleanZip,
  mergeProfiles,
  missingFields,
  profilesFromMatrix,
  SHIPPING_HEADERS,
  type RestaurantProfile,
} from "@/lib/restaurants/shipping";

const kingmac: RestaurantProfile = {
  name: "킹맥",
  phone: "010-2636-0042",
  address: "경남 통영시 무전8길 14-13 네오프라자 101호",
  zip: "53043",
  note: "사시미는 덩어리",
  depositor: "",
  aliases: [],
};
const golden: RestaurantProfile = {
  name: "골든비프",
  phone: "010-2391-5141",
  address: "서울 동작구 동작대로23길 15 1층 골든비프",
  zip: "07013",
  note: "",
  depositor: "",
  aliases: [],
};

describe("restaurant shipping labels", () => {
  it("fills the parcel template from saved restaurants, note goes to 배송메세지1", () => {
    const rows = buildShippingRows(
      [
        { id: "1", restaurant: "골든비프", item: "육회 4kg", qty: 1 },
        { id: "2", restaurant: "킹맥", item: "육회 4kg", qty: 1 },
        { id: "3", restaurant: "킹 맥", item: "육사시미 덩어리 1kg", qty: 1 },
      ],
      [kingmac, golden],
    );
    expect(rows).toEqual([
      ["골든비프", "육회 4kg", 1, "010-2391-5141", golden.address, "07013", "", "", ""],
      ["킹맥", "육회 4kg", 1, "010-2636-0042", kingmac.address, "53043", "사시미는 덩어리", "", ""],
      ["킹맥", "육사시미 덩어리 1kg", 1, "010-2636-0042", kingmac.address, "53043", "사시미는 덩어리", "", ""],
    ]);
  });

  it("adds up the same restaurant and item", () => {
    const rows = buildShippingRows(
      [
        { id: "1", restaurant: "킹맥", item: "육회 4kg", qty: 1 },
        { id: "2", restaurant: "킹맥", item: "육회  4kg", qty: 2 },
      ],
      [kingmac],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0][2]).toBe(3);
  });

  it("keeps leading zeros in the downloaded sheet", () => {
    const book = buildShippingWorkbook([{ id: "1", restaurant: "골든비프", item: "육회 4kg", qty: 1 }], [golden]);
    const bytes = XLSX.write(book, { type: "array", bookType: "xlsx" });
    const back = XLSX.read(bytes, { type: "array" });
    const matrix = XLSX.utils.sheet_to_json<unknown[]>(back.Sheets[back.SheetNames[0]], { header: 1 });
    expect(matrix[0]).toEqual([...SHIPPING_HEADERS]);
    expect(matrix[1][5]).toBe("07013");
    expect(matrix[1][3]).toBe("010-2391-5141");
  });

  it("imports the Google sheet 가게리스트 layout", () => {
    const profiles = profilesFromMatrix([
      ["받는분성명", "내품명", "내품수량", "받는분전화번호", "받는분주소(전체, 분할)", "받는분우편번호", "주의사항", "입금자명"],
      ["모퉁이집 ", "", "", "010-2345-2327", "경기도 고양시 덕양구 신원로 40-36", "10568", "", "강민서"],
      ["골든비프", "", "", "010-2391-5141", "서울 동작구 동작대로23길 15", "7013", "", ""],
      ["", "", "", "", "", "", "", ""],
    ]);
    expect(profiles.map((p) => p.name)).toEqual(["모퉁이집", "골든비프"]);
    expect(profiles[0].depositor).toBe("강민서");
    expect(profiles[1].zip).toBe("07013");
  });

  it("merges imports without wiping filled fields", () => {
    const merged = mergeProfiles([kingmac], [{ ...kingmac, note: "", depositor: "김사장" }, golden]);
    expect(merged).toHaveLength(2);
    expect(merged[0].note).toBe("사시미는 덩어리");
    expect(merged[0].depositor).toBe("김사장");
  });

  it("cleans names, zips and flags missing fields", () => {
    expect(cleanZip("7013")).toBe("07013");
    expect(cleanRestaurantProfiles([{ name: " 킹맥 " }, { name: "킹 맥" }, { name: "" }])).toHaveLength(1);
    expect(missingFields({ ...kingmac, address: "", zip: "" })).toEqual(["주소", "우편번호"]);
    expect(missingFields(undefined)).toEqual(["식당 등록"]);
  });
});

describe("restaurant orders → shipping lines", () => {
  const profiles: RestaurantProfile[] = [
    { ...golden },
    { ...kingmac, aliases: ["캥맥"] },
    { name: "스시므라", phone: "010-8234-5709", address: "경상북도 구미시 인동38길 5-9", zip: "39449", note: "", depositor: "", aliases: [] },
  ];
  const lines = [
    { product: "육회", size: "1kg", qty: 4, memo: "골든비프" },
    { product: "육회", size: "1kg", qty: 4, memo: "캥맥" },
    { product: "육사시미 덩어리", size: "1kg", qty: 1, memo: "캥맥" },
    { product: "육사시미 덩어리", size: "1kg", qty: 2, memo: "스시므라 구미" },
    { product: "육회", size: "500g", qty: 1, memo: "" },
  ];

  it("adds up weight per restaurant and product, using the registered name", () => {
    const { orders, unmatched, noName } = shippingFromRestaurantOrders(lines, profiles);
    expect(orders.map((o) => [o.restaurant, o.item, o.qty])).toEqual([
      ["골든비프", "육회 4kg", 1],
      ["킹맥", "육회 4kg", 1],
      ["킹맥", "육사시미 덩어리 1kg", 1],
      ["스시므라 구미", "육사시미 덩어리 2kg", 1],
    ]);
    expect(unmatched).toEqual(["스시므라 구미"]);
    expect(noName).toBe(1);
  });

  it("re-import replaces imported lines and keeps hand-entered ones", () => {
    const first = shippingFromRestaurantOrders(lines.slice(0, 2), profiles).orders;
    const hand = { id: "h", restaurant: "스시므라", item: "육회 2kg", qty: 1 };
    const current = applyRestaurantOrders([hand], first);
    expect(restaurantOrdersInSync(current, first)).toBe(true);
    const changed = shippingFromRestaurantOrders(
      [{ product: "육회", size: "1kg", qty: 5, memo: "골든비프" }],
      profiles,
    ).orders;
    expect(restaurantOrdersInSync(current, changed)).toBe(false);
    expect(applyRestaurantOrders(current, changed).map((o) => o.item)).toEqual(["육회 2kg", "육회 5kg"]);
  });

  it("finds a restaurant by its other name", () => {
    expect(findRestaurant(profiles, "캥 맥")?.name).toBe("킹맥");
    expect(cleanAliases("캥맥, 킹맥집,,캥맥")).toEqual(["캥맥", "킹맥집"]);
  });
});
