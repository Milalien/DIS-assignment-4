export interface SalesTransaction {
  transactionId: string;
  orderId: string;
  customerId: string;
  customerName: string;
  customerAge: number | null;
  customerGender: string;
  customerSegment: string;
  orderDate: string;
  orderTime: string;
  salesChannel: string;
  storeId: string;
  storeName: string;
  country: string;
  region: string;
  city: string;
  productId: string;
  productName: string;
  productCategory: string;
  productSubcategory: string;
  quantity: number;
  unitPrice: number;
  discountPercentage: number;
  salesAmount: number;
  costAmount: number;
  profit: number;
  paymentMethod: string;
  orderStatus: string;
  shippingMethod: string;
  deliveryDays: number | null;
  returnFlag: string;
  returnReason: string | null;
  salesRepresentative: string;
  promotionCode: string | null;
  customerRating: number | null;
  inventoryLevel: number | null;
  orderYear: number;
}

export type EditableTransactionField =
  | "customerName"
  | "city"
  | "productName"
  | "quantity"
  | "unitPrice"
  | "salesAmount"
  | "orderStatus"
  | "paymentMethod";

export interface TransactionResult {
  transaction: SalesTransaction;
  version: number;
  sources: ("postgres" | "mongodb")[];
  replicationState: "synced" | "single" | "pending";
}

export interface ReplicationOperation {
  operation_id: string;
  transaction_id: string;
  expected_version: number;
  version: number;
  payload: SalesTransaction;
}
