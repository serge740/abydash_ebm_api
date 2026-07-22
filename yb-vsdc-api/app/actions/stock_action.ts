import { getNumberFromItemCode, getTaxAmountByType, getTaxRateByType } from '#helpers/ebm_helper'
import Item from '#models/item'
import ItemComposition from '#models/item_composition'
import Stock from '#models/stock'
import StockMaster from '#models/stock_master'
import User from '#models/user'
import db from '@adonisjs/lucid/services/db'
import { EbmStocksService } from '#services/ebm/ebm_stock_service'
import {
  EbmItemSave,
  EbmStock,
  InventoryItem,
  EbmItem,
  EbmPurchaseItem,
  EbmYesOrNo
} from '#types/ebm/ebm_service_type'
import {
  EbmApiResponseCode,
  EbmProductType,
  EbmRegistrationType,
  EbmStockInOutType,
  EbmPackagingUnit,
  EbmUnitOfQuantity,
  EbmTaxType
} from '#types/ebm/ebm_type'
import { saveItemValidator } from '#validators/ebm_item_validator'
import { saveStockMasterValidator, saveStockValidator } from '#validators/ebm_stock_validator'
import { Infer } from '@vinejs/vine/types'
import { DateTime } from 'luxon'

export class StockAction {
  static async syncItems(user: User) {

    const ebmData = {
      lastRequestDt: user.itemLastReqDt || '20180101000000',
    }

    const { result, data } = await new EbmStocksService(user).selectItems(ebmData)

    if (result.resultCd !== EbmApiResponseCode.ServerSucceeded && result.resultCd !== EbmApiResponseCode.NoSearchResult) {
      throw result.resultMsg || JSON.stringify(result)
    }

    if (result.resultCd === EbmApiResponseCode.ServerSucceeded && data.length > 0) {
      const newItemsCodes = new Map()

      for (const { code } of data) {
        newItemsCodes.set(getNumberFromItemCode(code), code)
      }

      const newCode = Math.max(...newItemsCodes.keys())

      const lastCode = user.lastItemCode ? getNumberFromItemCode(user.lastItemCode) : -1

      user.lastItemCode = newCode > lastCode ? newItemsCodes.get(newCode) : user.lastItemCode

      await user.related('items').updateOrCreateMany(data, 'code')
    }

    await user.merge({ itemLastReqDt: result.resultDt }).save()

    // Auto-sync stock items (Req #64)
    await this.syncStockItems(user)

    return Promise.resolve(data.length)
  }


  static async createItem(user: User, payload: Infer<typeof saveItemValidator>, itemCode?: string): Promise<Item> {
    const code = itemCode ? itemCode : user.generateItemCode(payload.code)

    const ebmItemData: EbmItemSave = {
      ...payload,
      typeCode: payload.typeCode as EbmProductType,
      groupPriceL1: payload.groupPriceOne,
      groupPriceL2: payload.groupPriceTwo,
      groupPriceL3: payload.groupPriceThree,
      groupPriceL4: payload.groupPriceFour,
      groupPriceL5: payload.groupPriceFive,
      code,
    }

    const res = await new EbmStocksService(user).saveStockItems(ebmItemData)

    const {
      tin,
      //@ts-ignore do not find group type becuase of ...payload in ebmItemData object creation
      groupPriceOne,
      //@ts-ignore do not find group type becuase of ...payload in ebmItemData object creation
      groupPriceTwo,
      //@ts-ignore do not find group type becuase of ...payload in ebmItemData object creation
      groupPriceThree,
      //@ts-ignore do not find group type becuase of ...payload in ebmItemData object creation
      groupPriceFour,
      //@ts-ignore do not find group type becuase of ...payload in ebmItemData object creation
      groupPriceFive,
      branchId,
      ...newItem
    } = ebmItemData

    if (res.resultCd === EbmApiResponseCode.ServerSucceeded) {
      user.lastItemCode = code

      // §3.3.8.3 — register the new item in EBM's stock master at zero so it exists before any movement
      const ebmItemMasterData: InventoryItem = {
        tin: user.tin,
        registrantName: user.taxPayerName,
        registrantId: user.tin.toString(),
        modifierName: user.taxPayerName,
        modifierId: user.tin.toString(),
        branchId: user.branchId,
        itemCode: code,
        remainQuantity: 0,
      }

      const [item] = await Promise.all([
        Item.create({
          userId: user.id,
          regristantName: user.taxPayerName,
          regristrantId: user.tin.toString(),
          modifierName: user.taxPayerName,
          modifierId: user.tin.toString(),
          rraModYn: EbmYesOrNo.No,
          ...newItem,
        }),

        new EbmStocksService(user).saveStockMaster(ebmItemMasterData),
        user.related('stockMasters').create({
          itemCode: code,
          remainQuantity: 0,
          branchId: user.branchId,
          registrantId: user.tin.toString(),
          registrantName: user.taxPayerName,
          modifierId: user.tin.toString(),
          modifierName: user.taxPayerName,
          originalStoredAndReleaseNo: 0,
        }),
        user.save(),
      ])

      return Promise.resolve(item)
    }

    throw res.resultMsg
  }

  static async saveStockMaster(user: User, payload: Infer<typeof saveStockMasterValidator>, originalStoredAndReleaseNo: number) {
    const ebmItemData: InventoryItem = {
      ...payload,
    }

    const res = await new EbmStocksService(user).saveStockMaster(ebmItemData)

    if (res.resultCd === EbmApiResponseCode.ServerSucceeded) {
      const { tin, ...stockData } = ebmItemData
      const stock = await user.related('stockMasters').query().where({ itemCode: payload.itemCode }).first()

      if (stock) {
        return await stock.merge({ remainQuantity: stock.remainQuantity + stockData.remainQuantity }).save()
      }

      return await user.related('stockMasters').create({
        ...stockData,
        originalStoredAndReleaseNo
      })
    }

    throw new Error('Cannot create save master')
  }

  static async saveStockItems(
    user: User,
    payload: Infer<typeof saveStockValidator>
  ) {

    user.lastStockNo = Number(user.lastStockNo) + 1

    const ebmItemData: EbmStock = {
      storedAndReleasedNo: user.lastStockNo,
      registrationType: EbmRegistrationType.Manual,
      ...payload,
      originalStoredAndReleaseNo: payload.originalStoredAndReleaseNo || user.lastStockNo
    }

    const res = await new EbmStocksService(user).saveStock(ebmItemData)

    if (res.resultCd === EbmApiResponseCode.ServerSucceeded) {
      const { tin, ...stockData } = ebmItemData

      const [stock] = await Promise.all([
        Stock.create({
          ...stockData,
          items: { data: stockData.items },
          userId: user.id,
          branchId: stockData.branchId ?? user.branchId,
          regristrantId: user.tin.toString(),
          regristrantName: user.taxPayerName,
          modifierId: user.tin.toString(),
          modifierName: user.taxPayerName,
        }),
        user.save(),
      ])

      return Promise.resolve({ stock, originalStoredAndReleaseNo: ebmItemData.originalStoredAndReleaseNo })
    }

    throw res.resultMsg
  }

  static async syncStockItems(user: User) {
    const ebmData = {
      lastRequestDt: user.stockLastReqDt || '20180101000000',
    }

    const res = await new EbmStocksService(user).selectStockItems(ebmData)

    if (res.resultCd !== EbmApiResponseCode.ServerSucceeded && res.resultCd !== EbmApiResponseCode.NoSearchResult) {
      throw res.resultMsg || JSON.stringify(res)
    }

    let itemsSynced = 0
    if (res.resultCd === EbmApiResponseCode.ServerSucceeded && res.data?.stockList) {
      const stockList = res.data.stockList
      for (const stock of stockList) {
        await user.related('stockMasters').updateOrCreate(
          { itemCode: stock.itemCd },
          {
            remainQuantity: stock.rsdQty,
            tin: user.tin.toString(),
            branchId: user.branchId,
            registrantId: user.tin.toString(),
            registrantName: user.taxPayerName,
            modifierId: user.tin.toString(),
            modifierName: user.taxPayerName,
            originalStoredAndReleaseNo: 0, // Placeholder for sync
          }
        )
      }
      itemsSynced = stockList.length
    }

    await user.merge({ stockLastReqDt: res.resultDt }).save()

    return Promise.resolve(itemsSynced)
  }

  static async decrementStock(user: User, items: EbmItem[]) {
    if (user.isTrainingMode) return

    const ebmStocksService = new EbmStocksService(user)

    // Composed/bundle items: deduct component stock in addition to the parent item itself
    const componentLines = await this.buildComponentStockLines(user, items)
    const balanceUpdates = [
      ...items.map((i) => ({ code: i.code, quantity: i.quantity })),
      ...componentLines.map((c) => ({ code: c.code, quantity: c.quantity })),
    ]

    // §3.3.8 — the stock in/out (movement) record must be sent before the stock master (balance) update
    const stockData: Infer<typeof saveStockValidator> = {
      items: [
        ...items.map((i, index) => ({
          barcode: i.barcode,
          code: i.code,
          name: i.name,
          quantity: i.quantity,
          totalAmount: i.totalAmount,
          classificationCode: i.classificationCode,
          taxationType: i.taxTypeCode,
          taxAmount: i.taxAmount,
          sequenceNo: index + 1,
          packageNo: i.packageNo || 0,
          packageUnit: i.packagingUnitCode || EbmPackagingUnit.ExtraCountableItem,
          quantityUnit: i.quantityUnitCode || EbmUnitOfQuantity.PiecesItem,
          price: i.unitPrice,
          supplyPrice: i.totalAmount - i.taxAmount,
          discountAmount: 0,
          taxableAmount: i.totalAmount - i.taxAmount,
        })),
        ...componentLines.map((c, index) => ({ ...c.line, sequenceNo: items.length + index + 1 })),
      ],
      occuredDt: DateTime.now().toFormat('yyyyMMdd'),
      storedAndReleasedType: EbmStockInOutType.OutgoingSale,
      totalAmount: items.reduce((a, b) => a + b.totalAmount, 0) + componentLines.reduce((a, c) => a + c.line.totalAmount, 0),
      totalItem: items.length + componentLines.length,
      totalTaxableAmount: items.reduce((a, b) => a + (b.totalAmount - b.taxAmount), 0) + componentLines.reduce((a, c) => a + c.line.taxableAmount, 0),
      totalTaxAmount: items.reduce((a, b) => a + b.taxAmount, 0) + componentLines.reduce((a, c) => a + c.line.taxAmount, 0),
    }
    await this.saveStockItems(user, stockData)

    for (const { code, quantity } of balanceUpdates) {
      // Row-locked so two concurrent sales of the same item can't both read the same
      // starting balance and both write, which is how remainQuantity used to go negative.
      const newQuantity = await db.transaction(async (trx) => {
        const stock = await StockMaster.query({ client: trx })
          .where('itemCode', code)
          .where('userId', user.id)
          .forUpdate()
          .first()
        if (!stock) return null

        const nq = Math.max(0, stock.remainQuantity - quantity)
        stock.useTransaction(trx)
        await stock.merge({ remainQuantity: nq }).save()
        return nq
      })

      if (newQuantity === null) continue

      // Sync balance with EBM
      const ebmItemMasterData: InventoryItem = {
        tin: user.tin,
        registrantName: user.taxPayerName,
        registrantId: user.tin.toString(),
        modifierName: user.taxPayerName,
        modifierId: user.tin.toString(),
        branchId: user.branchId,
        itemCode: code,
        remainQuantity: newQuantity,
      }
      await ebmStocksService.saveStockMaster(ebmItemMasterData)
    }
  }

  // §5.4 — selling/refunding a composed (bundle) item must also move its components' stock.
  // Returns one movement line + balance delta per component, scaled by the parent quantity sold.
  private static async buildComponentStockLines(user: User, items: EbmItem[]) {
    const lines: { code: string; quantity: number; line: { code: string; name: string; classificationCode: string; taxationType: EbmTaxType; quantity: number; price: number; supplyPrice: number; totalAmount: number; taxAmount: number; taxableAmount: number; barcode?: string; packageNo: number; packageUnit: EbmPackagingUnit; quantityUnit: EbmUnitOfQuantity; discountAmount: number } }[] = []

    for (const item of items) {
      const compositions = await ItemComposition.query()
        .where('itemCode', item.code)
        .where('userId', user.id)

      if (compositions.length === 0) continue

      const componentCodes = compositions.map((c) => c.componentItemCode)
      const componentItems = await Item.query().whereIn('code', componentCodes).where('userId', user.id)
      const componentByCode = new Map(componentItems.map((c) => [c.code, c]))

      for (const composition of compositions) {
        const component = componentByCode.get(composition.componentItemCode)
        if (!component) continue

        const quantity = composition.quantity * item.quantity
        const totalAmount = composition.cost * quantity
        const taxRate = getTaxRateByType(component.taxTypeCode)
        const taxAmount = taxRate > 0 ? (getTaxAmountByType(component.taxTypeCode) * totalAmount) / taxRate : 0

        lines.push({
          code: component.code,
          quantity,
          line: {
            code: component.code,
            name: component.name,
            classificationCode: component.classificationCode,
            taxationType: component.taxTypeCode,
            quantity,
            price: composition.cost,
            supplyPrice: totalAmount - taxAmount,
            totalAmount,
            taxAmount,
            taxableAmount: totalAmount - taxAmount,
            barcode: component.barcode,
            packageNo: 0,
            packageUnit: component.packagingUnitCode || EbmPackagingUnit.ExtraCountableItem,
            quantityUnit: component.quantityUnitCode || EbmUnitOfQuantity.PiecesItem,
            discountAmount: 0,
          },
        })
      }
    }

    return lines
  }

  static async incrementStock(user: User, items: EbmItem[]) {
    if (user.isTrainingMode) return

    const ebmStocksService = new EbmStocksService(user)

    // Composed/bundle items: restore component stock in addition to the parent item itself
    const componentLines = await this.buildComponentStockLines(user, items)
    const balanceUpdates = [
      ...items.map((i) => ({ code: i.code, quantity: i.quantity })),
      ...componentLines.map((c) => ({ code: c.code, quantity: c.quantity })),
    ]

    // §3.3.8 — the stock in/out (movement) record must be sent before the stock master (balance) update
    const stockData: Infer<typeof saveStockValidator> = {
      items: [
        ...items.map((i, index) => ({
          barcode: i.barcode,
          code: i.code,
          name: i.name,
          quantity: i.quantity,
          totalAmount: i.totalAmount,
          classificationCode: i.classificationCode,
          taxationType: i.taxTypeCode,
          taxAmount: i.taxAmount,
          sequenceNo: index + 1,
          packageNo: i.packageNo || 0,
          packageUnit: i.packagingUnitCode || EbmPackagingUnit.ExtraCountableItem,
          quantityUnit: i.quantityUnitCode || EbmUnitOfQuantity.PiecesItem,
          price: i.unitPrice,
          supplyPrice: i.totalAmount - i.taxAmount,
          discountAmount: 0,
          taxableAmount: i.totalAmount - i.taxAmount,
        })),
        ...componentLines.map((c, index) => ({ ...c.line, sequenceNo: items.length + index + 1 })),
      ],
      occuredDt: DateTime.now().toFormat('yyyyMMdd'),
      storedAndReleasedType: EbmStockInOutType.IncomingReturn,
      totalAmount: items.reduce((a, b) => a + b.totalAmount, 0) + componentLines.reduce((a, c) => a + c.line.totalAmount, 0),
      totalItem: items.length + componentLines.length,
      totalTaxableAmount: items.reduce((a, b) => a + (b.totalAmount - b.taxAmount), 0) + componentLines.reduce((a, c) => a + c.line.taxableAmount, 0),
      totalTaxAmount: items.reduce((a, b) => a + b.taxAmount, 0) + componentLines.reduce((a, c) => a + c.line.taxAmount, 0),
    }
    await this.saveStockItems(user, stockData)

    for (const { code, quantity } of balanceUpdates) {
      const newQuantity = await db.transaction(async (trx) => {
        const stock = await StockMaster.query({ client: trx })
          .where('itemCode', code)
          .where('userId', user.id)
          .forUpdate()
          .first()
        if (!stock) return null

        const nq = stock.remainQuantity + quantity
        stock.useTransaction(trx)
        await stock.merge({ remainQuantity: nq }).save()
        return nq
      })

      if (newQuantity === null) continue

      // Sync balance with EBM
      const ebmItemMasterData: InventoryItem = {
        tin: user.tin,
        registrantName: user.taxPayerName,
        registrantId: user.tin.toString(),
        modifierName: user.taxPayerName,
        modifierId: user.tin.toString(),
        branchId: user.branchId,
        itemCode: code,
        remainQuantity: newQuantity,
      }
      await ebmStocksService.saveStockMaster(ebmItemMasterData)
    }
  }

  static async updateStockFromImport(user: User, items: EbmPurchaseItem[]) {
    if (user.isTrainingMode) return

    const ebmStocksService = new EbmStocksService(user)

    // §3.3.8 — the stock in/out (movement) record must be sent before the stock master (balance) update
    const stockData: Infer<typeof saveStockValidator> = {
      items: items.map((i, index) => ({
        barcode: '',
        code: i.code,
        name: i.name,
        quantity: i.quantity,
        totalAmount: i.totalAmount,
        classificationCode: i.classificationCode,
        taxationType: i.taxationType,
        taxAmount: i.taxAmount,
        sequenceNo: index + 1,
        packageNo: i.packageNo || 0,
        packageUnit: i.packageUnit || EbmPackagingUnit.ExtraCountableItem,
        quantityUnit: i.quantityUnit || EbmUnitOfQuantity.PiecesItem,
        price: i.price,
        supplyPrice: i.totalAmount - i.taxAmount,
        discountAmount: 0,
        taxableAmount: i.totalAmount - i.taxAmount,
      })),
      occuredDt: DateTime.now().toFormat('yyyyMMdd'),
      storedAndReleasedType: EbmStockInOutType.IncomingImport,
      totalAmount: items.reduce((a, b) => a + b.totalAmount, 0),
      totalItem: items.length,
      totalTaxableAmount: items.reduce((a, b) => a + (b.totalAmount - b.taxAmount), 0),
      totalTaxAmount: items.reduce((a, b) => a + b.taxAmount, 0),
    }
    await this.saveStockItems(user, stockData)

    for (const item of items) {
      const stock = await user.related('stockMasters').query().where({ itemCode: item.code }).first()

      let newQuantity = item.quantity
      if (stock) {
        newQuantity = stock.remainQuantity + item.quantity
        await stock.merge({ remainQuantity: newQuantity }).save()
      } else {
        await user.related('stockMasters').create({
          itemCode: item.code,
          remainQuantity: newQuantity,
          branchId: user.branchId,
          registrantId: user.tin.toString(),
          registrantName: user.taxPayerName,
          modifierId: user.tin.toString(),
          modifierName: user.taxPayerName,
          originalStoredAndReleaseNo: 0,
        })
      }

      // Sync balance with EBM
      const ebmItemMasterData: InventoryItem = {
        tin: user.tin,
        registrantName: user.taxPayerName,
        registrantId: user.tin.toString(),
        modifierName: user.taxPayerName,
        modifierId: user.tin.toString(),
        branchId: user.branchId,
        itemCode: item.code,
        remainQuantity: newQuantity,
      }
      await ebmStocksService.saveStockMaster(ebmItemMasterData)
    }
  }
}
