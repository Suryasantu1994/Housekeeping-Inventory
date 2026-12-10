import React, { useState, useEffect, useMemo, useRef } from 'react';
import { db, formatFirebaseTimestamp } from '../lib/firebase';
import { collection, query, onSnapshot, orderBy, where } from 'firebase/firestore';
import { Material, Transaction } from '../types';
import { Search, ArrowUpRight, ArrowDownRight, Package, FileText, Building2, X } from 'lucide-react';
import { useAuth } from '../contexts/AuthContext';

interface BuildingIssuanceSummary {
  building: string;
  issuedQty: number;
  issuanceCount: number;
  totalValue: number;
  lastIssuedAt: string;
}

export default function StockLedger() {
  const { user: currentUser, profile: currentProfile } = useAuth();
  const [materials, setMaterials] = useState<Material[]>([]);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [selectedMaterial, setSelectedMaterial] = useState<string>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [showItemSuggestions, setShowItemSuggestions] = useState(false);
  const searchBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const qMaterials = query(collection(db, 'materials'));
    const unsubscribeMaterials = onSnapshot(qMaterials, (snapshot) => {
      const data: Material[] = [];
      snapshot.forEach((doc) => {
        data.push({ id: doc.id, ...doc.data() } as Material);
      });
      setMaterials(data.sort((a, b) => a.name.localeCompare(b.name)));
    });

    const isAdmin = currentProfile?.role === 'admin' || currentUser?.email === 'vkatakam@gitam.edu';
    const assignedBuildings = currentProfile?.assignedBuildings || [];

    let qTransactions;
    if (isAdmin) {
      qTransactions = query(collection(db, 'transactions'), orderBy('timestamp', 'desc'));
    } else if (assignedBuildings.length > 0) {
      qTransactions = query(
        collection(db, 'transactions'),
        where('building', 'in', assignedBuildings.slice(0, 10)),
        orderBy('timestamp', 'desc')
      );
    }

    const unsubscribeTransactions = qTransactions ? onSnapshot(qTransactions, (snapshot) => {
      const data: Transaction[] = snapshot.docs.map(doc => {
        const d = doc.data();
        return {
          id: doc.id,
          ...d,
          timestamp: formatFirebaseTimestamp(d.timestamp)
        } as Transaction;
      });
      setTransactions(data);
    }) : (() => {
      setTransactions([]);
      return () => {};
    })();

    return () => {
      unsubscribeMaterials();
      unsubscribeTransactions();
    };
  }, [currentProfile, currentUser]);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (searchBoxRef.current && !searchBoxRef.current.contains(event.target as Node)) {
        setShowItemSuggestions(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const matchedMaterials = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    if (!q) return materials;
    return materials.filter(m =>
      m.name.toLowerCase().includes(q) ||
      (m.category || '').toLowerCase().includes(q) ||
      (m.vendorName || '').toLowerCase().includes(q)
    );
  }, [materials, searchTerm]);

  // Resolve the active material being inspected:
  // either explicitly chosen via dropdown/suggestion, or uniquely matched by the item search query.
  const activeMaterial = useMemo<Material | null>(() => {
    if (selectedMaterial !== 'all') {
      return materials.find(m => m.id === selectedMaterial) || null;
    }
    if (searchTerm.trim() && matchedMaterials.length === 1) {
      return matchedMaterials[0];
    }
    return null;
  }, [selectedMaterial, materials, searchTerm, matchedMaterials]);

  const activeMaterialId = activeMaterial?.id || (selectedMaterial !== 'all' ? selectedMaterial : null);

  const handleSelectMaterial = (materialId: string, materialName?: string) => {
    setSelectedMaterial(materialId);
    if (materialId === 'all') {
      setSearchTerm('');
    } else if (materialName) {
      setSearchTerm(materialName);
    }
    setShowItemSuggestions(false);
  };

  const handleClearFilter = () => {
    setSelectedMaterial('all');
    setSearchTerm('');
    setShowItemSuggestions(false);
  };

  const ledgerEntries = useMemo(() => {
    if (!activeMaterialId) {
      const q = searchTerm.trim().toLowerCase();
      if (!q) return transactions;
      return transactions.filter(t =>
        (t.materialName || '').toLowerCase().includes(q) ||
        (t.note || '').toLowerCase().includes(q) ||
        (t.building || '').toLowerCase().includes(q)
      );
    }

    const materialTransactions = transactions
      .filter(t => t.materialId === activeMaterialId)
      .sort((a, b) => {
        const timeA = new Date(a.timestamp).getTime();
        const timeB = new Date(b.timestamp).getTime();
        return (isNaN(timeA) ? 0 : timeA) - (isNaN(timeB) ? 0 : timeB);
      });

    let runningBalance = 0;
    const ledgerWithBalance = materialTransactions.map(t => {
      const qty = Number(t.quantity) || 0;
      if (t.type === 'in') {
        runningBalance += qty;
      } else {
        runningBalance -= qty;
      }
      return { ...t, balance: runningBalance };
    });

    return ledgerWithBalance.reverse();
  }, [activeMaterialId, transactions, searchTerm]);

  const itemSummary = useMemo(() => {
    if (!activeMaterialId) return null;

    const itemTransactions = transactions.filter(t => t.materialId === activeMaterialId);
    let totalReceivedQty = 0;
    let totalIssuedQty = 0;
    const buildingMap = new Map<string, BuildingIssuanceSummary>();

    for (const t of itemTransactions) {
      const qty = Number(t.quantity) || 0;
      const price = Number(t.unitPrice) || 0;
      if (qty <= 0) continue;

      if (t.type === 'in') {
        totalReceivedQty += qty;
      } else if (t.type === 'out') {
        totalIssuedQty += qty;
        const buildingName = t.building?.trim() || 'Unassigned Building';
        const existing = buildingMap.get(buildingName) || {
          building: buildingName,
          issuedQty: 0,
          issuanceCount: 0,
          totalValue: 0,
          lastIssuedAt: t.timestamp
        };

        existing.issuedQty += qty;
        existing.issuanceCount += 1;
        existing.totalValue += qty * price;
        if (new Date(t.timestamp).getTime() > new Date(existing.lastIssuedAt).getTime()) {
          existing.lastIssuedAt = t.timestamp;
        }
        buildingMap.set(buildingName, existing);
      }
    }

    const buildingWise = Array.from(buildingMap.values()).sort((a, b) => b.issuedQty - a.issuedQty);
    const currentStock = Number(activeMaterial?.currentStock) || 0;

    return {
      currentStock,
      totalReceivedQty,
      totalIssuedQty,
      buildingWise
    };
  }, [activeMaterialId, activeMaterial, transactions]);

  return (
    <div className="space-y-8 pb-20">
      {/* Search & Select Controls */}
      <div className="flex flex-col lg:flex-row gap-6">
        <div className="flex-1 space-y-2 relative" ref={searchBoxRef}>
          <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
            Search Particular Item
          </label>
          <div className="relative">
            <Search className="absolute left-5 top-1/2 -translate-y-1/2 w-5 h-5 text-gray-400" />
            <input
              type="text"
              placeholder="Type item name to view total qty & building-wise issued qty..."
              className="w-full pl-14 pr-12 py-4 bg-white border border-gray-100 rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none transition-all shadow-sm"
              value={searchTerm}
              onFocus={() => setShowItemSuggestions(true)}
              onChange={(e) => {
                const value = e.target.value;
                setSearchTerm(value);
                setShowItemSuggestions(true);
                if (selectedMaterial !== 'all') {
                  setSelectedMaterial('all');
                }
              }}
            />
            {(searchTerm || selectedMaterial !== 'all') && (
              <button
                type="button"
                onClick={handleClearFilter}
                className="absolute right-4 top-1/2 -translate-y-1/2 p-1.5 text-gray-400 hover:text-gray-700 hover:bg-gray-100 rounded-xl transition-colors"
                title="Clear search & selection"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          {showItemSuggestions && searchTerm.trim().length > 0 && selectedMaterial === 'all' && (
            <div className="absolute left-0 right-0 top-full mt-2 bg-white rounded-2xl border border-gray-100 shadow-2xl z-30 max-h-72 overflow-y-auto divide-y divide-gray-50">
              {matchedMaterials.length > 0 ? (
                matchedMaterials.map((mat) => (
                  <button
                    key={mat.id}
                    type="button"
                    onClick={() => handleSelectMaterial(mat.id, mat.name)}
                    className="w-full px-5 py-3.5 text-left hover:bg-blue-50/60 transition-colors flex items-center justify-between gap-4"
                  >
                    <div>
                      <p className="text-sm font-black text-gray-900">{mat.name}</p>
                      <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                        {mat.category} • {mat.unit}{mat.vendorName ? ` • ${mat.vendorName}` : ''}
                      </p>
                    </div>
                    <div className="text-right shrink-0">
                      <span className="text-xs font-black text-blue-600 bg-blue-50 px-3 py-1 rounded-lg">
                        Stock: {mat.currentStock} {mat.unit}
                      </span>
                    </div>
                  </button>
                ))
              ) : (
                <div className="px-5 py-4 text-xs font-bold text-gray-400 uppercase tracking-widest">
                  No matching items found
                </div>
              )}
            </div>
          )}
        </div>

        <div className="lg:w-1/3 space-y-2">
          <label className="text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">Select Material</label>
          <select
            className="w-full px-6 py-4 bg-white border border-gray-100 rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none cursor-pointer shadow-sm appearance-none"
            value={activeMaterialId || 'all'}
            onChange={(e) => {
              const id = e.target.value;
              if (id === 'all') {
                handleClearFilter();
              } else {
                const mat = materials.find(m => m.id === id);
                handleSelectMaterial(id, mat?.name);
              }
            }}
          >
            <option value="all">All Materials</option>
            {materials.map(m => (
              <option key={m.id} value={m.id}>{m.name}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Quick-pick chips if search matches multiple items */}
      {selectedMaterial === 'all' && searchTerm.trim().length > 0 && matchedMaterials.length > 1 && (
        <div className="bg-white p-4 rounded-2xl border border-gray-100 shadow-sm flex flex-wrap items-center gap-2">
          <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest mr-2">
            Matching Items ({matchedMaterials.length}):
          </span>
          {matchedMaterials.slice(0, 8).map(mat => (
            <button
              key={mat.id}
              type="button"
              onClick={() => handleSelectMaterial(mat.id, mat.name)}
              className="px-3.5 py-1.5 bg-gray-50 hover:bg-blue-600 hover:text-white text-gray-800 rounded-xl text-xs font-bold transition-colors border border-gray-100"
            >
              {mat.name} ({mat.currentStock} {mat.unit})
            </button>
          ))}
        </div>
      )}

      {/* Item Totals & Building-Wise Issuance Summary */}
      {activeMaterial && itemSummary && (
        <div className="space-y-6">
          <div className="bg-gray-900 p-8 sm:p-10 rounded-[2.5rem] text-white shadow-2xl shadow-gray-200">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6 mb-8">
              <div className="flex items-center gap-4">
                <div className="w-14 h-14 bg-white/10 rounded-2xl flex items-center justify-center shrink-0">
                  <Package className="w-7 h-7 text-blue-400" />
                </div>
                <div>
                  <p className="text-[10px] font-black text-blue-400 uppercase tracking-widest">Item Summary</p>
                  <h2 className="text-2xl sm:text-3xl font-black uppercase tracking-tight mt-0.5">
                    {activeMaterial.name}
                  </h2>
                  <p className="text-xs font-bold text-gray-400 uppercase tracking-widest mt-1">
                    {activeMaterial.category} • Unit: {activeMaterial.unit}
                    {activeMaterial.vendorName ? ` • Vendor: ${activeMaterial.vendorName}` : ''}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={handleClearFilter}
                className="self-start lg:self-center inline-flex items-center gap-2 px-4 py-2 bg-white/10 hover:bg-white/20 text-white rounded-xl text-[10px] font-black uppercase tracking-widest transition-colors"
              >
                <X className="w-3.5 h-3.5" />
                Show All Items
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="bg-white/5 border border-white/10 rounded-2xl p-5">
                <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest">
                  Total Current Qty
                </p>
                <p className="text-3xl font-black text-white tracking-tight mt-2">
                  {itemSummary.currentStock.toLocaleString()}{' '}
                  <span className="text-sm font-bold text-gray-400">{activeMaterial.unit}</span>
                </p>
              </div>
              <div className="bg-white/5 border border-white/10 rounded-2xl p-5">
                <p className="text-[10px] font-black text-emerald-400 uppercase tracking-widest">
                  Total Received Qty (In)
                </p>
                <p className="text-3xl font-black text-emerald-400 tracking-tight mt-2">
                  +{itemSummary.totalReceivedQty.toLocaleString()}{' '}
                  <span className="text-sm font-bold text-emerald-200/70">{activeMaterial.unit}</span>
                </p>
              </div>
              <div className="bg-white/5 border border-white/10 rounded-2xl p-5">
                <p className="text-[10px] font-black text-amber-400 uppercase tracking-widest">
                  Total Issued Qty (Out)
                </p>
                <p className="text-3xl font-black text-amber-400 tracking-tight mt-2">
                  {itemSummary.totalIssuedQty.toLocaleString()}{' '}
                  <span className="text-sm font-bold text-amber-200/70">{activeMaterial.unit}</span>
                </p>
              </div>
            </div>
          </div>

          {/* Building-wise Issued Qty Breakdown */}
          <div className="bg-white rounded-[2.5rem] border border-gray-100 shadow-xl shadow-gray-200/40 overflow-hidden">
            <div className="px-8 py-6 border-b border-gray-100 bg-gray-50/50 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 bg-blue-50 text-blue-600 rounded-xl flex items-center justify-center">
                  <Building2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-lg font-black text-gray-900 uppercase tracking-tight">
                    Building-Wise Issued Quantity
                  </h3>
                  <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                    Distribution of {activeMaterial.name} across buildings
                  </p>
                </div>
              </div>
              <span className="text-xs font-black text-blue-600 bg-blue-50 px-4 py-2 rounded-xl uppercase tracking-widest">
                {itemSummary.buildingWise.length}{' '}
                {itemSummary.buildingWise.length === 1 ? 'Building' : 'Buildings'}
              </span>
            </div>

            {itemSummary.buildingWise.length > 0 ? (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-gray-50/30">
                      <th className="px-8 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest">Building</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Issuances</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Issued Qty</th>
                      <th className="px-6 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest">Share</th>
                      <th className="px-8 py-4 text-[10px] font-black text-gray-400 uppercase tracking-widest text-right">Last Issued</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {itemSummary.buildingWise.map((row) => {
                      const sharePct = itemSummary.totalIssuedQty > 0
                        ? Math.round((row.issuedQty / itemSummary.totalIssuedQty) * 100)
                        : 0;
                      return (
                        <tr key={row.building} className="hover:bg-gray-50/50 transition-colors">
                          <td className="px-8 py-4">
                            <span className="text-sm font-black text-gray-900">{row.building}</span>
                          </td>
                          <td className="px-6 py-4 text-center">
                            <span className="text-xs font-bold text-gray-500 bg-gray-100 px-2.5 py-1 rounded-lg">
                              {row.issuanceCount}
                            </span>
                          </td>
                          <td className="px-6 py-4 text-center">
                            <span className="text-sm font-black text-red-600 bg-red-50 px-3 py-1 rounded-lg">
                              {row.issuedQty.toLocaleString()} {activeMaterial.unit}
                            </span>
                          </td>
                          <td className="px-6 py-4 min-w-[160px]">
                            <div className="flex items-center gap-3">
                              <svg className="flex-1 h-2 bg-gray-100 rounded-full overflow-hidden" aria-hidden="true">
                                <rect
                                  x="0"
                                  y="0"
                                  width={`${sharePct}%`}
                                  height="100%"
                                  rx="4"
                                  className="fill-blue-600"
                                />
                              </svg>
                              <span className="text-xs font-black text-gray-600 w-10 text-right">{sharePct}%</span>
                            </div>
                          </td>
                          <td className="px-8 py-4 text-right text-xs font-bold text-gray-500">
                            {new Date(row.lastIssuedAt).toLocaleDateString()}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr className="bg-gray-50/80 border-t border-gray-100">
                      <td className="px-8 py-4 text-xs font-black text-gray-900 uppercase tracking-widest">
                        Total Issued
                      </td>
                      <td className="px-6 py-4 text-center text-xs font-black text-gray-700">
                        {itemSummary.buildingWise.reduce((sum, r) => sum + r.issuanceCount, 0)}
                      </td>
                      <td className="px-6 py-4 text-center text-sm font-black text-gray-900">
                        {itemSummary.totalIssuedQty.toLocaleString()} {activeMaterial.unit}
                      </td>
                      <td className="px-6 py-4 text-xs font-black text-gray-500">100%</td>
                      <td className="px-8 py-4"></td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            ) : (
              <div className="text-center py-12 text-xs font-bold text-gray-400 uppercase tracking-widest">
                No building issuances recorded for this item yet
              </div>
            )}
          </div>
        </div>
      )}

      {/* Chronological Stock Ledger Table */}
      <div className="bg-white rounded-[2.5rem] border border-gray-100 shadow-xl shadow-gray-200/40 overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="bg-gray-50/50">
                <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest">Date & Time</th>
                <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest">Material</th>
                <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest">Type</th>
                <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Qty</th>
                {activeMaterialId && (
                  <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest text-center">Balance</th>
                )}
                <th className="px-8 py-6 text-[10px] font-black text-gray-400 uppercase tracking-widest">Reference / Note</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {ledgerEntries.map((entry: any) => (
                <tr key={entry.id} className="hover:bg-gray-50/50 transition-colors">
                  <td className="px-8 py-6">
                    <div className="flex flex-col">
                      <span className="text-sm font-black text-gray-900">
                        {new Date(entry.timestamp).toLocaleDateString()}
                      </span>
                      <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                        {new Date(entry.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                      </span>
                    </div>
                  </td>
                  <td className="px-8 py-6">
                    <span className="text-sm font-bold text-gray-900">{entry.materialName || 'Unknown Material'}</span>
                  </td>
                  <td className="px-8 py-6">
                    <div className={`inline-flex items-center gap-2 px-3 py-1 rounded-full text-[10px] font-black uppercase tracking-widest ${
                      entry.type === 'in' ? 'bg-green-100 text-green-700' : 'bg-red-100 text-red-700'
                    }`}>
                      {entry.type === 'in' ? <ArrowDownRight className="w-3 h-3" /> : <ArrowUpRight className="w-3 h-3" />}
                      Stock {entry.type}
                    </div>
                  </td>
                  <td className="px-8 py-6 text-center">
                    <span className={`text-sm font-black ${entry.type === 'in' ? 'text-green-600' : 'text-red-600'}`}>
                      {entry.type === 'in' ? '+' : '-'}{entry.quantity}
                    </span>
                  </td>
                  {activeMaterialId && (
                    <td className="px-8 py-6 text-center">
                      <span className="text-sm font-black text-blue-600 bg-blue-50 px-3 py-1 rounded-lg">
                        {entry.balance}
                      </span>
                    </td>
                  )}
                  <td className="px-8 py-6">
                    <p className="text-sm font-medium text-gray-500 max-w-xs">{entry.note || '-'}</p>
                    {entry.building && (
                      <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mt-1">
                        Building: {entry.building}
                      </p>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {ledgerEntries.length === 0 && (
          <div className="text-center py-20">
            <FileText className="w-12 h-12 text-gray-200 mx-auto mb-4" />
            <p className="text-gray-400 font-bold uppercase tracking-widest">No transactions recorded</p>
          </div>
        )}
      </div>
    </div>
  );
}
