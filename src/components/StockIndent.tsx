import React, { useState, useEffect } from 'react';
import { collection, onSnapshot, query, orderBy, serverTimestamp, writeBatch, doc } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { Material, Vendor, PurchaseItem } from '../types';
import { Truck, AlertTriangle, Download, Calculator, Search, ShoppingCart, Check, FileSpreadsheet } from 'lucide-react';
import { motion } from 'motion/react';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';

interface IndentMaterialRow {
  materialId: string;
  name: string;
  category: string;
  unit: string;
  currentStock: number;
  minStock: number;
  isLowStock: boolean;
  suggestedQty: number;
  required: number;
  unitPrice: number;
  stockValue: number;
  totalValue: number;
}

interface VendorIndent {
  vendorKey: string;
  vendorName: string;
  vendorId?: string;
  contactPerson?: string;
  phone?: string;
  items: IndentMaterialRow[];
  lowStockCount: number;
  totalStockValue: number;
  totalVendorValue: number;
}

export default function StockIndent() {
  const [materials, setMaterials] = useState<Material[]>([]);
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedVendorFilter, setSelectedVendorFilter] = useState<string>('all');
  const [stockFilter, setStockFilter] = useState<'all' | 'low'>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [customQuantities, setCustomQuantities] = useState<Record<string, number>>({});
  const [isCreatingPO, setIsCreatingPO] = useState(false);
  const [createdOrdersCount, setCreatedOrdersCount] = useState<number | null>(null);

  useEffect(() => {
    const unsubMaterials = onSnapshot(
      query(collection(db, 'materials'), orderBy('name', 'asc')),
      (snapshot) => {
        setMaterials(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Material)));
        setLoading(false);
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'materials');
        setLoading(false);
      }
    );

    const unsubVendors = onSnapshot(
      query(collection(db, 'vendors'), orderBy('name', 'asc')),
      (snapshot) => {
        setVendors(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Vendor)));
      },
      (error) => {
        handleFirestoreError(error, OperationType.LIST, 'vendors');
      }
    );

    return () => {
      unsubMaterials();
      unsubVendors();
    };
  }, []);

  const resolveVendor = (material: Material): Vendor | undefined => {
    if (material.vendorId) {
      const byId = vendors.find(v => v.id === material.vendorId);
      if (byId) return byId;
    }
    if (material.vendorName) {
      const normalized = material.vendorName.trim().toLowerCase();
      return vendors.find(v => v.name.trim().toLowerCase() === normalized);
    }
    return undefined;
  };

  // Group ALL materials strictly by vendor
  const indentMap = materials.reduce((acc: Record<string, VendorIndent>, m) => {
    const current = Number(m.currentStock) || 0;
    const min = Number(m.minStock) || 0;
    const unitPrice = Number(m.unitPrice) || 0;
    const isLowStock = min > 0 && current <= min;

    if (stockFilter === 'low' && !isLowStock) {
      return acc;
    }

    const matchedVendor = resolveVendor(m);
    const vendorName = matchedVendor?.name || m.vendorName?.trim() || 'Unassigned';
    const vendorId = matchedVendor?.id || m.vendorId;
    const vendorKey = vendorId || `name:${vendorName.toLowerCase()}`;

    if (searchQuery.trim()) {
      const q = searchQuery.trim().toLowerCase();
      const matchesSearch =
        m.name.toLowerCase().includes(q) ||
        vendorName.toLowerCase().includes(q) ||
        (m.category || '').toLowerCase().includes(q);
      if (!matchesSearch) return acc;
    }

    if (!acc[vendorKey]) {
      acc[vendorKey] = {
        vendorKey,
        vendorName,
        vendorId,
        contactPerson: matchedVendor?.contactPerson,
        phone: matchedVendor?.phone,
        items: [],
        lowStockCount: 0,
        totalStockValue: 0,
        totalVendorValue: 0
      };
    }

    const suggestedQty = isLowStock ? Math.max(0, (min * 2) - current) : 0;
    const required = customQuantities[m.id] !== undefined ? customQuantities[m.id] : 0;
    const stockValue = current * unitPrice;
    const totalValue = required * unitPrice;

    if (isLowStock) {
      acc[vendorKey].lowStockCount += 1;
    }

    acc[vendorKey].items.push({
      materialId: m.id,
      name: m.name,
      category: m.category || 'Other',
      unit: m.unit || 'Units',
      currentStock: current,
      minStock: min,
      isLowStock,
      suggestedQty,
      required,
      unitPrice,
      stockValue,
      totalValue
    });

    acc[vendorKey].totalStockValue += stockValue;
    acc[vendorKey].totalVendorValue += totalValue;
    return acc;
  }, {});

  const allVendorIndents = (Object.values(indentMap) as VendorIndent[]).sort((a, b) => {
    if (a.vendorName === 'Unassigned') return 1;
    if (b.vendorName === 'Unassigned') return -1;
    return a.vendorName.localeCompare(b.vendorName);
  });

  const vendorIndents = selectedVendorFilter === 'all'
    ? allVendorIndents
    : allVendorIndents.filter(v => v.vendorKey === selectedVendorFilter);

  const totalStockValue = vendorIndents.reduce((sum, v) => sum + v.totalStockValue, 0);
  const totalIndentValue = vendorIndents.reduce((sum, v) => sum + v.totalVendorValue, 0);
  const totalMaterialsCount = vendorIndents.reduce((sum, v) => sum + v.items.length, 0);
  const orderableVendors = allVendorIndents.filter(
    indent => Boolean(indent.vendorId) && indent.items.some(item => item.required > 0)
  );

  const handleQuantityChange = (materialId: string, value: string) => {
    const parsed = Math.max(0, parseInt(value, 10) || 0);
    setCustomQuantities(prev => ({ ...prev, [materialId]: parsed }));
  };

  const exportVendorPDF = (indent: VendorIndent) => {
    const pdf = new jsPDF();
    pdf.setFontSize(20);
    pdf.text(`Stock Indent — ${indent.vendorName}`, 14, 20);

    pdf.setFontSize(11);
    pdf.setTextColor(100);
    pdf.text(`Generated on: ${new Date().toLocaleDateString()}`, 14, 28);
    if (indent.phone) {
      pdf.text(`Vendor Phone: ${indent.phone}`, 14, 34);
    }

    const rows = indent.items.map(item => [
      item.name,
      `${item.currentStock} ${item.unit}`,
      `${item.minStock}`,
      `${item.required}`,
      `Rs. ${item.unitPrice.toLocaleString()}`,
      `Rs. ${item.totalValue.toLocaleString()}`
    ]);

    autoTable(pdf, {
      startY: indent.phone ? 42 : 36,
      head: [['Material', 'Current Stock', 'Min', 'Indent Qty', 'Unit Price', 'Indent Value']],
      body: rows,
      foot: [['Total Indent Value', '', '', '', '', `Rs. ${indent.totalVendorValue.toLocaleString()}`]],
      theme: 'grid',
      headStyles: { fillColor: [17, 24, 39], textColor: [255, 255, 255], fontStyle: 'bold' },
      footStyles: { fillColor: [243, 244, 246], textColor: [17, 24, 39], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [249, 250, 251] }
    });

    pdf.save(`${indent.vendorName.replace(/\s+/g, '_')}_Stock_Indent.pdf`);
  };

  const exportAllToExcel = () => {
    if (vendorIndents.length === 0) return;

    const detailRows = vendorIndents.flatMap(indent =>
      indent.items.map(item => ({
        'Vendor Name': indent.vendorName,
        'Vendor Phone': indent.phone || '',
        'Material Name': item.name,
        'Category': item.category,
        'Unit': item.unit,
        'Current Stock': item.currentStock,
        'Min Stock': item.minStock,
        'Stock Status': item.isLowStock ? 'Low Stock' : 'In Stock',
        'Unit Price (INR)': item.unitPrice,
        'Stock Value (INR)': item.stockValue,
        'Indent Qty': item.required,
        'Indent Value (INR)': item.totalValue
      }))
    );

    const totalIndentQty = vendorIndents.reduce(
      (sum, v) => sum + v.items.reduce((s, item) => s + item.required, 0),
      0
    );

    detailRows.push({
      'Vendor Name': 'GRAND TOTAL',
      'Vendor Phone': '',
      'Material Name': `${totalMaterialsCount} Materials`,
      'Category': '',
      'Unit': '',
      'Current Stock': '' as unknown as number,
      'Min Stock': '' as unknown as number,
      'Stock Status': '',
      'Unit Price (INR)': '' as unknown as number,
      'Stock Value (INR)': totalStockValue,
      'Indent Qty': totalIndentQty,
      'Indent Value (INR)': totalIndentValue
    });

    const summaryRows = vendorIndents.map(indent => ({
      'Vendor Name': indent.vendorName,
      'Contact Person': indent.contactPerson || '',
      'Phone': indent.phone || '',
      'Materials Count': indent.items.length,
      'Low Stock Items': indent.lowStockCount,
      'Total Stock Value (INR)': indent.totalStockValue,
      'Total Indent Value (INR)': indent.totalVendorValue
    }));

    summaryRows.push({
      'Vendor Name': 'GRAND TOTAL',
      'Contact Person': '',
      'Phone': '',
      'Materials Count': totalMaterialsCount,
      'Low Stock Items': vendorIndents.reduce((sum, v) => sum + v.lowStockCount, 0),
      'Total Stock Value (INR)': totalStockValue,
      'Total Indent Value (INR)': totalIndentValue
    });

    const wb = XLSX.utils.book_new();

    const wsDetails = XLSX.utils.json_to_sheet(detailRows);
    wsDetails['!cols'] = [
      { wch: 24 },
      { wch: 15 },
      { wch: 28 },
      { wch: 18 },
      { wch: 12 },
      { wch: 14 },
      { wch: 12 },
      { wch: 13 },
      { wch: 16 },
      { wch: 18 },
      { wch: 12 },
      { wch: 18 }
    ];
    XLSX.utils.book_append_sheet(wb, wsDetails, 'All Vendor Indents');

    const wsSummary = XLSX.utils.json_to_sheet(summaryRows);
    wsSummary['!cols'] = [
      { wch: 26 },
      { wch: 20 },
      { wch: 15 },
      { wch: 16 },
      { wch: 16 },
      { wch: 22 },
      { wch: 22 }
    ];
    XLSX.utils.book_append_sheet(wb, wsSummary, 'Vendor Summary');

    const dateStamp = new Date().toISOString().split('T')[0];
    XLSX.writeFile(wb, `Stock_Indent_Report_All_${dateStamp}.xlsx`);
  };

  const handleCreateAllPurchaseOrders = async () => {
    if (orderableVendors.length === 0) return;

    setIsCreatingPO(true);
    try {
      const batch = writeBatch(db);
      const todayLabel = new Date().toLocaleDateString();

      orderableVendors.forEach((indent) => {
        const orderableItems = indent.items.filter(item => item.required > 0);
        const purchaseItems: PurchaseItem[] = orderableItems.map(item => ({
          materialId: item.materialId,
          materialName: item.name,
          quantity: item.required,
          unitPrice: item.unitPrice
        }));

        const totalAmount = purchaseItems.reduce((sum, item) => sum + (item.quantity * item.unitPrice), 0);

        const purchaseRef = doc(collection(db, 'purchases'));
        batch.set(purchaseRef, {
          vendorId: indent.vendorId,
          vendorName: indent.vendorName,
          items: purchaseItems,
          totalAmount,
          status: 'pending',
          timestamp: serverTimestamp(),
          note: `Created from Stock Indent (${todayLabel})`
        });
      });

      await batch.commit();

      setCreatedOrdersCount(orderableVendors.length);
      setTimeout(() => {
        setCreatedOrdersCount(null);
      }, 3000);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, 'purchases');
    } finally {
      setIsCreatingPO(false);
    }
  };

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-gray-400 font-bold uppercase tracking-widest">Loading indent data...</div>;
  }

  return (
    <div className="space-y-8 pb-20">
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6 bg-gray-900 p-8 sm:p-10 rounded-[2.5rem] text-white shadow-2xl shadow-gray-200">
        <div>
          <h2 className="text-3xl font-black uppercase tracking-tight leading-none">Stock Indent Report</h2>
          <p className="text-gray-400 text-xs font-bold mt-2 uppercase tracking-widest">
            Vendor-wise materials, stock valuation & replenishment quantities
          </p>
          <div className="flex flex-wrap gap-6 mt-6">
            <div>
              <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Vendors</p>
              <p className="text-xl font-black text-white mt-0.5">{vendorIndents.length}</p>
            </div>
            <div>
              <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Materials</p>
              <p className="text-xl font-black text-white mt-0.5">{totalMaterialsCount}</p>
            </div>
            <div>
              <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Current Stock Value</p>
              <p className="text-xl font-black text-emerald-400 mt-0.5">₹{totalStockValue.toLocaleString()}</p>
            </div>
          </div>
        </div>
        <div className="flex flex-col lg:items-end gap-4">
          <div className="lg:text-right">
            <p className="text-[10px] font-black text-blue-400 uppercase tracking-widest mb-1">Total Indent Value</p>
            <p className="text-4xl sm:text-5xl font-black tracking-tighter">₹{totalIndentValue.toLocaleString()}</p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              disabled={orderableVendors.length === 0 || isCreatingPO}
              onClick={handleCreateAllPurchaseOrders}
              title={
                orderableVendors.length > 0
                  ? `Create Purchase Orders for ${orderableVendors.length} vendor(s)`
                  : 'Enter Indent Qty above 0 for at least one vendor item to create POs'
              }
              className={`inline-flex items-center justify-center gap-2.5 px-5 py-3 rounded-2xl font-black text-xs uppercase tracking-widest transition-all shadow-lg active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed ${
                createdOrdersCount !== null
                  ? 'bg-emerald-500 text-white shadow-emerald-950/30'
                  : 'bg-blue-600 text-white hover:bg-blue-700 shadow-blue-950/30'
              }`}
            >
              {createdOrdersCount !== null ? (
                <>
                  <Check className="w-4 h-4" />
                  Created {createdOrdersCount} {createdOrdersCount === 1 ? 'PO' : 'POs'}
                </>
              ) : (
                <>
                  <ShoppingCart className="w-4 h-4" />
                  {isCreatingPO
                    ? 'Creating PO...'
                    : orderableVendors.length > 0
                    ? `Create PO (${orderableVendors.length})`
                    : 'Create PO'}
                </>
              )}
            </button>
            <button
              type="button"
              disabled={vendorIndents.length === 0}
              onClick={exportAllToExcel}
              className="inline-flex items-center justify-center gap-2.5 px-5 py-3 bg-emerald-500 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-emerald-600 transition-all shadow-lg shadow-emerald-950/30 active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              <FileSpreadsheet className="w-4 h-4" />
              Export Excel (All)
            </button>
          </div>
        </div>
      </div>

      {/* Filters Bar */}
      <div className="flex flex-col md:flex-row gap-4 items-stretch md:items-center justify-between bg-white p-4 rounded-2xl border border-gray-100 shadow-sm">
        <div className="relative flex-1">
          <Search className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400" />
          <input
            type="text"
            placeholder="Search vendor or material..."
            className="w-full pl-11 pr-4 py-2.5 bg-gray-50 border-none rounded-xl text-sm font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <select
            className="px-4 py-2.5 bg-gray-50 border-none rounded-xl text-sm font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none cursor-pointer"
            value={selectedVendorFilter}
            onChange={(e) => setSelectedVendorFilter(e.target.value)}
          >
            <option value="all">All Vendors ({allVendorIndents.length})</option>
            {allVendorIndents.map(v => (
              <option key={v.vendorKey} value={v.vendorKey}>
                {v.vendorName} ({v.items.length})
              </option>
            ))}
          </select>

          <div className="flex bg-gray-100 p-1 rounded-xl">
            <button
              type="button"
              onClick={() => setStockFilter('all')}
              className={`px-4 py-1.5 rounded-lg text-xs font-black uppercase tracking-widest transition-all ${
                stockFilter === 'all' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              All Materials
            </button>
            <button
              type="button"
              onClick={() => setStockFilter('low')}
              className={`px-4 py-1.5 rounded-lg text-xs font-black uppercase tracking-widest transition-all ${
                stockFilter === 'low' ? 'bg-white text-amber-600 shadow-sm' : 'text-gray-500 hover:text-gray-700'
              }`}
            >
              Low Stock Only
            </button>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-8">
        {vendorIndents.map((indent) => {
          return (
            <motion.div
              key={indent.vendorKey}
              initial={{ opacity: 0, y: 20 }}
              animate={{ opacity: 1, y: 0 }}
              className="bg-white rounded-[2.5rem] border border-gray-100 shadow-xl shadow-gray-200/40 overflow-hidden"
            >
              <div className="p-6 sm:p-8 border-b border-gray-100 bg-gray-50/50 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                <div className="flex items-center gap-4">
                  <div className="w-12 h-12 bg-gray-900 rounded-2xl flex items-center justify-center text-white shrink-0">
                    <Truck className="w-6 h-6" />
                  </div>
                  <div>
                    <h3 className="text-xl font-black text-gray-900 uppercase tracking-tight">{indent.vendorName}</h3>
                    <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mt-0.5">
                      {indent.items.length} {indent.items.length === 1 ? 'material' : 'materials'}
                      {indent.lowStockCount > 0 ? ` • ${indent.lowStockCount} low stock` : ''}
                      {indent.phone ? ` • ${indent.phone}` : ''}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-6">
                  <div>
                    <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-0.5">Stock Value</p>
                    <p className="text-lg font-black text-gray-700 tracking-tighter">₹{indent.totalStockValue.toLocaleString()}</p>
                  </div>
                  <div>
                    <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-0.5">Indent Value</p>
                    <p className="text-2xl font-black text-blue-600 tracking-tighter">₹{indent.totalVendorValue.toLocaleString()}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => exportVendorPDF(indent)}
                      className="flex items-center gap-2 px-4 py-2.5 bg-white border border-gray-200 text-gray-700 rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-gray-50 transition-all shadow-sm"
                      title="Export Vendor Indent PDF"
                    >
                      <Download className="w-3.5 h-3.5" />
                      PDF
                    </button>
                  </div>
                </div>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left">
                  <thead>
                    <tr className="bg-gray-50/30">
                      <th className="px-6 sm:px-8 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest">Material Name</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Stock / Min</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-right">Unit Price</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-right">Stock Value</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Indent Qty</th>
                      <th className="px-6 sm:px-8 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-right">Indent Value</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {indent.items.map((item) => (
                      <tr key={item.materialId} className="hover:bg-gray-50/50 transition-colors">
                        <td className="px-6 sm:px-8 py-5">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-bold text-gray-900">{item.name}</span>
                            {item.isLowStock && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 bg-amber-50 text-amber-600 rounded-md text-[10px] font-black uppercase tracking-wider">
                                <AlertTriangle className="w-3 h-3" />
                                Low
                              </span>
                            )}
                          </div>
                          <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mt-0.5">
                            {item.category} • {item.unit}
                          </p>
                        </td>
                        <td className="px-6 py-5 text-center">
                          <div className="flex items-center justify-center gap-2">
                            <span className={`text-xs font-black px-2 py-0.5 rounded-lg ${
                              item.isLowStock ? 'text-red-600 bg-red-50' : 'text-gray-900 bg-gray-100'
                            }`}>
                              {item.currentStock}
                            </span>
                            <span className="text-gray-300">/</span>
                            <span className="text-xs font-bold text-gray-500">{item.minStock}</span>
                          </div>
                        </td>
                        <td className="px-6 py-5 text-right font-medium text-gray-500">₹{item.unitPrice.toLocaleString()}</td>
                        <td className="px-6 py-5 text-right font-bold text-gray-700">₹{item.stockValue.toLocaleString()}</td>
                        <td className="px-6 py-5 text-center">
                          <input
                            type="number"
                            min="0"
                            className="w-20 px-3 py-1.5 bg-gray-50 border border-gray-200 rounded-xl text-center text-sm font-black text-blue-600 focus:ring-2 focus:ring-blue-500 outline-none"
                            value={item.required}
                            onChange={(e) => handleQuantityChange(item.materialId, e.target.value)}
                          />
                        </td>
                        <td className="px-6 sm:px-8 py-5 text-right font-black text-gray-900">₹{item.totalValue.toLocaleString()}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </motion.div>
          );
        })}

        {vendorIndents.length === 0 && (
          <div className="text-center py-20 bg-white rounded-[3rem] border border-dashed border-gray-200">
            <Calculator className="w-12 h-12 text-gray-200 mx-auto mb-4" />
            <p className="text-gray-400 font-bold uppercase tracking-widest">
              {stockFilter === 'low'
                ? 'No low-stock indents required. Switch to "All Materials" to view all vendor materials.'
                : 'No vendor materials found matching your filters.'}
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
