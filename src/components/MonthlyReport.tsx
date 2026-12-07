import React, { useState, useEffect } from 'react';
import { collection, onSnapshot, query, where, orderBy, doc, increment, runTransaction } from 'firebase/firestore';
import { db, handleFirestoreError, OperationType, formatFirebaseTimestamp } from '../lib/firebase';
import { Transaction, Building, Material } from '../types';
import { Building2, Calendar, FileText, ChevronDown, Package, Download, Pencil, Trash2, X, Save, AlertTriangle, Clock } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { useAuth } from '../contexts/AuthContext';
import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';

interface MaterialSummary {
  materialId: string;
  materialName: string;
  totalQuantity: number;
  totalAmount: number;
  unit?: string;
  entries: Transaction[];
}

interface BuildingSummary {
  buildingId: string;
  buildingName: string;
  totalAmount: number;
  items: {
    materialId: string;
    materialName: string;
    totalQuantity: number;
    amount: number;
  }[];
}

export default function MonthlyReport() {
  const { user: currentUser, profile: currentProfile } = useAuth();
  const isAdmin = currentProfile?.role === 'admin';
  const [reportType, setReportType] = useState<'consumption' | 'received'>('consumption');
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [buildings, setBuildings] = useState<Building[]>([]);
  const [materials, setMaterials] = useState<Material[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedMonth, setSelectedMonth] = useState(new Date().getMonth());
  const [selectedYear, setSelectedYear] = useState(new Date().getFullYear());
  const [expandedBuilding, setExpandedBuilding] = useState<string | null>(null);
  const [expandedMaterial, setExpandedMaterial] = useState<string | null>(null);

  const [editingEntry, setEditingEntry] = useState<{ entry: Transaction; unit?: string } | null>(null);
  const [editForm, setEditForm] = useState({
    quantity: 1,
    unitPrice: 0,
    date: '',
    note: '',
    adjustStock: true
  });
  const [deleteTarget, setDeleteTarget] = useState<{
    title: string;
    subtitle: string;
    entries: Transaction[];
    materialId: string;
    unit?: string;
  } | null>(null);
  const [deleteAdjustStock, setDeleteAdjustStock] = useState(true);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    const transPath = 'transactions';
    const buildPath = 'buildings';
    const matPath = 'materials';

    const assignedBuildings = currentProfile?.assignedBuildings || [];

    // Fetch all transactions for the selected type
    let qTrans;
    if (isAdmin) {
      qTrans = query(
        collection(db, transPath),
        where('type', '==', reportType === 'consumption' ? 'out' : 'in'),
        orderBy('timestamp', 'desc')
      );
    } else if (assignedBuildings.length > 0) {
      if (reportType === 'consumption') {
        qTrans = query(
          collection(db, transPath),
          where('type', '==', 'out'),
          where('building', 'in', assignedBuildings.slice(0, 10)),
          orderBy('timestamp', 'desc')
        );
      } else {
        qTrans = query(
          collection(db, transPath),
          where('type', '==', 'in'),
          orderBy('timestamp', 'desc')
        );
      }
    }

    const unsubTrans = qTrans ? onSnapshot(qTrans, (snapshot) => {
      const docs = snapshot.docs.map(doc => {
        const data = doc.data();
        return { 
          id: doc.id, 
          ...data,
          timestamp: formatFirebaseTimestamp(data.timestamp)
        } as Transaction;
      });
      setTransactions(docs);
      setLoading(false);
    }, (error) => {
      handleFirestoreError(error, OperationType.LIST, transPath);
    }) : (() => {
      setTransactions([]);
      setLoading(false);
      return () => {};
    })();

    const qBuild = query(collection(db, buildPath), orderBy('name', 'asc'));
    const unsubBuild = onSnapshot(qBuild, (snapshot) => {
      setBuildings(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Building)));
    });

    const qMat = query(collection(db, matPath), orderBy('name', 'asc'));
    const unsubMat = onSnapshot(qMat, (snapshot) => {
      setMaterials(snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() } as Material)));
    });

    return () => {
      unsubTrans();
      unsubBuild();
      unsubMat();
    };
  }, [currentProfile, reportType, isAdmin]);

  const filteredTransactions = transactions.filter(t => {
    try {
      const date = new Date(t.timestamp);
      return date.getMonth() === selectedMonth && date.getFullYear() === selectedYear;
    } catch (e) {
      return false;
    }
  });

  // Consumption Report Data
  const buildingSummaries: BuildingSummary[] = buildings.map(building => {
    const buildingTrans = filteredTransactions.filter(t => t.building === building.name);
    
    const materialMap = new Map<string, { materialId: string, materialName: string, totalQuantity: number, amount: number }>();
    
    let totalAmount = 0;
    buildingTrans.forEach(t => {
      const materialId = t.materialId || 'unknown';
      const materialName = t.materialName || 'Unknown Material';
      const existing = materialMap.get(materialId) || { materialId, materialName, totalQuantity: 0, amount: 0 };
      
      const itemAmount = t.quantity * t.unitPrice;
      existing.totalQuantity += t.quantity;
      existing.amount += itemAmount;
      totalAmount += itemAmount;
      
      materialMap.set(materialId, existing);
    });

    return {
      buildingId: building.id || building.name,
      buildingName: building.name,
      totalAmount,
      items: Array.from(materialMap.values()).sort((a, b) => b.amount - a.amount)
    };
  }).filter(summary => summary.items.length > 0)
    .sort((a, b) => b.totalAmount - a.totalAmount);

  // Received Materials Report Data
  const receivedSummaries: MaterialSummary[] = Array.from(
    filteredTransactions.reduce((acc, t) => {
      if (!t.materialId && (!t.quantity || t.quantity <= 0)) return acc;
      const matId = t.materialId || 'unknown';
      const material = materials.find(m => m.id === matId);
      const matName = t.materialName || material?.name || 'Unknown Material';
      const existing = acc.get(matId) || {
        materialId: matId,
        materialName: matName,
        totalQuantity: 0,
        totalAmount: 0,
        unit: material?.unit,
        entries: []
      };
      
      const qty = Number(t.quantity) || 0;
      const price = Number(t.unitPrice) || 0;
      existing.totalQuantity += qty;
      existing.totalAmount += qty * price;
      if (material?.unit) existing.unit = material.unit;
      existing.entries.push(t);
      
      acc.set(matId, existing);
      return acc;
    }, new Map<string, MaterialSummary>()).values()
  ) as MaterialSummary[];
  receivedSummaries.forEach(s => {
    s.entries.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
  });
  receivedSummaries.sort((a, b) => b.totalAmount - a.totalAmount);

  const months = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  const years = Array.from({ length: 5 }, (_, i) => new Date().getFullYear() - i);

  const toLocalDateInput = (timestamp: string) => {
    const d = new Date(timestamp);
    if (isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  const openEditModal = (entry: Transaction, unit?: string) => {
    setEditingEntry({ entry, unit });
    setEditForm({
      quantity: Number(entry.quantity) || 1,
      unitPrice: Number(entry.unitPrice) || 0,
      date: toLocalDateInput(entry.timestamp),
      note: entry.note || '',
      adjustStock: true
    });
    setActionError(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingEntry || !isAdmin) return;
    if (editForm.quantity <= 0) {
      setActionError('Quantity must be greater than 0.');
      return;
    }

    setIsSubmitting(true);
    setActionError(null);

    try {
      const { entry } = editingEntry;
      await runTransaction(db, async (transaction) => {
        const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');
        const transRef = doc(db, 'transactions', entry.id);
        const hasMaterial = Boolean(entry.materialId && entry.materialId !== 'unknown');
        const materialRef = hasMaterial ? doc(db, 'materials', entry.materialId) : null;

        // 1. ALL READS FIRST
        const [transSnap, materialSnap] = await Promise.all([
          transaction.get(transRef),
          materialRef ? transaction.get(materialRef) : Promise.resolve(null),
          transaction.get(userProfileRef)
        ]);

        if (!transSnap.exists()) {
          throw new Error('This receipt entry no longer exists.');
        }

        const oldData = transSnap.data();
        const oldQty = Number(oldData.quantity) || 0;
        const newQty = Number(editForm.quantity);
        const newPrice = Number(editForm.unitPrice) || 0;
        const qtyDiff = newQty - oldQty;

        const originalDateStr = toLocalDateInput(entry.timestamp);
        const dateChanged = Boolean(editForm.date && editForm.date !== originalDateStr);
        const updatePayload: Record<string, any> = {
          quantity: newQty,
          unitPrice: newPrice,
          totalAmount: newQty * newPrice,
          note: editForm.note.trim()
        };

        if (dateChanged && editForm.date) {
          updatePayload.timestamp = new Date(`${editForm.date}T12:00:00`).toISOString();
        }

        // 2. ALL WRITES AFTER READS
        transaction.update(transRef, updatePayload);

        if (editForm.adjustStock && materialRef && materialSnap && materialSnap.exists() && qtyDiff !== 0) {
          transaction.update(materialRef, {
            currentStock: increment(qtyDiff)
          });
        }
      });

      setEditingEntry(null);
    } catch (error: any) {
      console.error('Error updating received entry:', error);
      setActionError(error?.message || 'Failed to update entry. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget || !isAdmin) return;
    setIsSubmitting(true);
    setActionError(null);

    try {
      await runTransaction(db, async (transaction) => {
        const userProfileRef = doc(db, 'userProfiles', currentUser?.uid || 'unknown');
        const transRefs = deleteTarget.entries.map(item => doc(db, 'transactions', item.id));
        const hasMaterial = Boolean(deleteTarget.materialId && deleteTarget.materialId !== 'unknown');
        const materialRef = hasMaterial ? doc(db, 'materials', deleteTarget.materialId) : null;

        // 1. ALL READS FIRST
        const [transSnaps, materialSnap] = await Promise.all([
          Promise.all(transRefs.map(ref => transaction.get(ref))),
          materialRef ? transaction.get(materialRef) : Promise.resolve(null),
          transaction.get(userProfileRef)
        ]);

        const totalQtyToDeduct = transSnaps.reduce((sum, snap) => {
          if (!snap.exists()) return sum;
          return sum + (Number(snap.data().quantity) || 0);
        }, 0);

        // 2. ALL WRITES AFTER READS
        transSnaps.forEach(snap => {
          if (snap.exists()) {
            transaction.delete(snap.ref);
          }
        });

        if (deleteAdjustStock && materialRef && materialSnap && materialSnap.exists() && totalQtyToDeduct !== 0) {
          transaction.update(materialRef, {
            currentStock: increment(-totalQtyToDeduct)
          });
        }
      });

      setDeleteTarget(null);
    } catch (error: any) {
      console.error('Error deleting received entry:', error);
      setActionError(error?.message || 'Failed to delete entry. Please try again.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (loading) {
    return <div className="flex items-center justify-center h-64 text-gray-400 font-bold uppercase tracking-widest">Generating Report...</div>;
  }

  const exportToPDF = (summary: BuildingSummary) => {
    const doc = new jsPDF();
    const monthName = months[selectedMonth];
    
    doc.setFontSize(22);
    doc.text('Monthly Consumption Report', 14, 20);
    
    doc.setFontSize(12);
    doc.setTextColor(100);
    doc.text(`Building: ${summary.buildingName}`, 14, 30);
    doc.text(`Period: ${monthName} ${selectedYear}`, 14, 37);
    doc.text(`Generated on: ${new Date().toLocaleDateString()}`, 14, 44);
    
    const tableData = summary.items.map(item => [
      item.materialName,
      item.totalQuantity.toLocaleString(),
      `Rs. ${item.amount.toLocaleString()}`
    ]);

    autoTable(doc, {
      startY: 55,
      head: [['Material Name', 'Total Quantity', 'Total Amount']],
      body: tableData,
      foot: [['Total Consumption Value', '', `Rs. ${summary.totalAmount.toLocaleString()}`]],
      theme: 'grid',
      headStyles: { fillColor: [17, 24, 39], textColor: [255, 255, 255], fontStyle: 'bold' },
      footStyles: { fillColor: [243, 244, 246], textColor: [17, 24, 39], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [249, 250, 251] },
      margin: { top: 55 }
    });

    doc.save(`${summary.buildingName}_${monthName}_${selectedYear}_Consumption_Report.pdf`);
  };

  const exportReceivedToPDF = () => {
    const doc = new jsPDF();
    const monthName = months[selectedMonth];
    
    doc.setFontSize(22);
    doc.text('Monthly Received Materials Report', 14, 20);
    
    doc.setFontSize(12);
    doc.setTextColor(100);
    doc.text(`Period: ${monthName} ${selectedYear}`, 14, 30);
    doc.text(`Generated on: ${new Date().toLocaleDateString()}`, 14, 37);
    
    const tableData = receivedSummaries.map(item => [
      item.materialName,
      `${item.totalQuantity.toLocaleString()} ${item.unit || ''}`,
      `Rs. ${item.totalAmount.toLocaleString()}`
    ]);

    autoTable(doc, {
      startY: 45,
      head: [['Material Name', 'Total Received Qty', 'Total Value']],
      body: tableData,
      foot: [['Grand Total Received Value', '', `Rs. ${receivedSummaries.reduce((a, b) => a + b.totalAmount, 0).toLocaleString()}`]],
      theme: 'grid',
      headStyles: { fillColor: [17, 24, 39], textColor: [255, 255, 255], fontStyle: 'bold' },
      footStyles: { fillColor: [243, 244, 246], textColor: [17, 24, 39], fontStyle: 'bold' },
      alternateRowStyles: { fillColor: [249, 250, 251] },
      margin: { top: 45 }
    });

    doc.save(`Received_Materials_${monthName}_${selectedYear}_Report.pdf`);
  };

  const grandTotal = reportType === 'consumption' 
    ? buildingSummaries.reduce((acc, curr) => acc + curr.totalAmount, 0)
    : receivedSummaries.reduce((acc, curr) => acc + curr.totalAmount, 0);

  return (
    <div className="space-y-8">
      <div className="bg-white p-8 rounded-[2rem] border border-gray-100 shadow-sm flex flex-col gap-8">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div>
            <h2 className="text-3xl font-black text-gray-900 tracking-tight leading-none uppercase">Reports</h2>
            <p className="text-sm text-gray-500 font-medium mt-2">Generate and export inventory reports</p>
          </div>
          
          <div className="flex items-center gap-3">
            <div className="relative">
              <Calendar className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
              <select
                className="pl-11 pr-10 py-3 bg-gray-50 border-none rounded-xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none appearance-none cursor-pointer"
                value={selectedMonth}
                onChange={(e) => setSelectedMonth(parseInt(e.target.value))}
              >
                {months.map((m, i) => (
                  <option key={m} value={i}>{m}</option>
                ))}
              </select>
            </div>
            
            <div className="relative">
              <select
                className="px-6 py-3 bg-gray-50 border-none rounded-xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none appearance-none cursor-pointer"
                value={selectedYear}
                onChange={(e) => setSelectedYear(parseInt(e.target.value))}
              >
                {years.map(y => (
                  <option key={y} value={y}>{y}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="flex bg-gray-100 p-1.5 rounded-2xl w-fit self-center">
          <button
            onClick={() => setReportType('consumption')}
            className={`px-8 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${
              reportType === 'consumption' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-400 hover:text-gray-600'
            }`}
          >
            Consumption
          </button>
          <button
            onClick={() => setReportType('received')}
            className={`px-8 py-3 rounded-xl text-xs font-black uppercase tracking-widest transition-all ${
              reportType === 'received' ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-400 hover:text-gray-600'
            }`}
          >
            Received Materials
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className={`p-8 rounded-[2rem] text-white shadow-xl shadow-gray-200 transition-colors ${reportType === 'consumption' ? 'bg-gray-900' : 'bg-blue-600'}`}>
          <p className="text-[10px] font-black uppercase tracking-[0.2em] opacity-60 mb-2">
            {reportType === 'consumption' ? 'Grand Total Issued' : 'Grand Total Received'}
          </p>
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-black tracking-tighter">₹{grandTotal.toLocaleString()}</span>
          </div>
        </div>
        <div className="bg-white p-8 rounded-[2rem] border border-gray-100 shadow-sm">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400 mb-2">
            {reportType === 'consumption' ? 'Active Buildings' : 'Total Items'}
          </p>
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-black tracking-tighter text-gray-900">
              {reportType === 'consumption' ? buildingSummaries.length : receivedSummaries.length}
            </span>
            <span className="text-xs font-bold text-gray-400">{reportType === 'consumption' ? 'Buildings' : 'Materials'}</span>
          </div>
        </div>
        <div className="bg-white p-8 rounded-[2rem] border border-gray-100 shadow-sm">
          <p className="text-[10px] font-black uppercase tracking-[0.2em] text-gray-400 mb-2">Total Units</p>
          <div className="flex items-baseline gap-2">
            <span className="text-3xl font-black tracking-tighter text-gray-900">
              {filteredTransactions.reduce((acc, t) => acc + (Number(t.quantity) || 0), 0).toLocaleString()}
            </span>
            <span className="text-xs font-bold text-gray-400">Units</span>
          </div>
        </div>
      </div>

      <div className="space-y-4">
        <div className="flex items-center justify-between px-4">
          <h3 className="text-[10px] font-black text-gray-400 uppercase tracking-[0.2em]">
            {reportType === 'consumption' ? 'Building Wise Breakdown' : 'Material Wise Breakdown'}
          </h3>
          {reportType === 'received' && receivedSummaries.length > 0 && (
            <button
              onClick={exportReceivedToPDF}
              className="flex items-center gap-2 px-4 py-2 bg-blue-50 text-blue-600 rounded-xl font-black text-[10px] uppercase tracking-widest hover:bg-blue-100 transition-all shadow-sm"
            >
              <Download className="w-3.5 h-3.5" />
              Export Full Report
            </button>
          )}
        </div>

        <AnimatePresence mode="popLayout">
          {reportType === 'consumption' ? (
            buildingSummaries.length > 0 ? (
              buildingSummaries.map((summary) => (
                <motion.div
                  key={summary.buildingId}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0, scale: 0.95 }}
                  className="bg-white rounded-[2rem] border border-gray-100 shadow-sm overflow-hidden"
                >
                  <div
                    className="w-full p-6 md:p-8 flex items-center justify-between hover:bg-gray-50 transition-colors cursor-pointer"
                    onClick={() => setExpandedBuilding(expandedBuilding === summary.buildingId ? null : summary.buildingId)}
                  >
                    <div className="flex items-center gap-6">
                      <div className="w-14 h-14 bg-gray-50 rounded-2xl flex items-center justify-center text-gray-400 group-hover:text-blue-600 transition-colors">
                        <Building2 className="w-7 h-7" />
                      </div>
                      <div className="text-left">
                        <h4 className="text-xl font-black text-gray-900 tracking-tight">{summary.buildingName}</h4>
                        <p className="text-xs font-bold text-gray-500 uppercase tracking-widest mt-1">
                          {summary.items.length} materials issued
                        </p>
                      </div>
                    </div>
                    
                    <div className="flex items-center gap-4 sm:gap-8">
                      <div className="text-right hidden sm:block">
                        <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-1">Total Value</p>
                        <p className="text-xl font-black text-gray-900 tracking-tighter">₹{summary.totalAmount.toLocaleString()}</p>
                      </div>
                      
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          exportToPDF(summary);
                        }}
                        className="p-3 bg-blue-50 text-blue-600 rounded-xl hover:bg-blue-100 transition-all active:scale-95 group/btn shadow-sm"
                        title="Export PDF"
                      >
                        <Download className="w-5 h-5 group-hover/btn:scale-110 transition-transform" />
                      </button>

                      <button
                        className={`p-3 rounded-xl transition-all ${expandedBuilding === summary.buildingId ? 'bg-gray-900 text-white rotate-180' : 'bg-gray-100 text-gray-400'}`}
                      >
                        <ChevronDown className="w-5 h-5" />
                      </button>
                    </div>
                  </div>

                  <AnimatePresence>
                    {expandedBuilding === summary.buildingId && (
                      <motion.div
                        key="expanded-details"
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        className="border-t border-gray-50"
                      >
                        <div className="p-8 space-y-4">
                          <div className="grid grid-cols-4 px-4 py-2 text-[10px] font-black text-gray-400 uppercase tracking-widest">
                            <div className="col-span-2">Material Name</div>
                            <div className="text-center">Quantity</div>
                            <div className="text-right">Amount</div>
                          </div>
                          <div className="space-y-2">
                            {summary.items.map((item, idx) => (
                              <div key={item.materialId || idx} className="grid grid-cols-4 px-4 py-4 bg-gray-50 rounded-2xl items-center hover:bg-white hover:shadow-md transition-all border border-transparent hover:border-gray-100 group">
                                <div className="col-span-2 flex items-center gap-3">
                                  <Package className="w-4 h-4 text-gray-300 group-hover:text-blue-500 transition-colors" />
                                  <span className="font-bold text-gray-900">{item.materialName}</span>
                                </div>
                                <div className="text-center font-black text-gray-600">
                                  {item.totalQuantity.toLocaleString()}
                                </div>
                                <div className="text-right font-black text-gray-900 flex items-center justify-end gap-1">
                                  <span className="text-[10px] text-gray-400">₹</span>
                                  {item.amount.toLocaleString()}
                                </div>
                              </div>
                            ))}
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </motion.div>
              ))
            ) : (
              <motion.div key="no-consumption-records" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <NoRecordsView months={months} selectedMonth={selectedMonth} selectedYear={selectedYear} />
              </motion.div>
            )
          ) : (
            receivedSummaries.length > 0 ? (
              <motion.div
                key="received-materials-container"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="space-y-3"
              >
                {receivedSummaries.map((summary, idx) => {
                  const isExpanded = expandedMaterial === summary.materialId;
                  return (
                    <div
                      key={summary.materialId || idx}
                      className="bg-white rounded-[2rem] border border-gray-100 shadow-sm overflow-hidden"
                    >
                      <div
                        onClick={() => setExpandedMaterial(isExpanded ? null : summary.materialId)}
                        className="p-6 md:px-8 flex flex-col sm:flex-row sm:items-center justify-between gap-4 hover:bg-gray-50/70 transition-colors cursor-pointer"
                      >
                        <div className="flex items-center gap-4 min-w-0">
                          <div className="p-3.5 bg-blue-50 rounded-2xl shrink-0">
                            <Package className="w-5 h-5 text-blue-600" />
                          </div>
                          <div className="min-w-0">
                            <h4 className="font-black text-gray-900 text-lg tracking-tight truncate">{summary.materialName}</h4>
                            <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest mt-0.5">
                              {summary.entries.length} {summary.entries.length === 1 ? 'receipt entry' : 'receipt entries'}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center justify-between sm:justify-end gap-6 sm:gap-8">
                          <div className="text-left sm:text-center">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-0.5">Total Received</p>
                            <div className="flex items-baseline gap-1.5">
                              <span className="text-xl font-black text-gray-900 tracking-tighter">
                                {summary.totalQuantity.toLocaleString()}
                              </span>
                              {summary.unit && (
                                <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">{summary.unit}</span>
                              )}
                            </div>
                          </div>

                          <div className="text-right">
                            <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mb-0.5">Total Value</p>
                            <span className="text-xl font-black text-blue-600 tracking-tighter">
                              ₹{summary.totalAmount.toLocaleString()}
                            </span>
                          </div>

                          <div className="flex items-center gap-2">
                            {isAdmin && (
                              <>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (summary.entries.length === 1) {
                                      openEditModal(summary.entries[0], summary.unit);
                                    } else {
                                      setExpandedMaterial(summary.materialId);
                                    }
                                  }}
                                  className="p-2.5 bg-blue-50 text-blue-600 rounded-xl hover:bg-blue-100 transition-colors"
                                  title={summary.entries.length === 1 ? 'Edit Received Entry' : 'View Entries to Edit'}
                                >
                                  <Pencil className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setActionError(null);
                                    setDeleteAdjustStock(true);
                                    setDeleteTarget({
                                      title: summary.entries.length === 1 ? 'Delete Received Entry' : 'Delete All Monthly Receipts',
                                      subtitle: summary.entries.length === 1
                                        ? `Remove ${summary.totalQuantity.toLocaleString()} ${summary.unit || 'units'} of ${summary.materialName}?`
                                        : `Remove all ${summary.entries.length} receipt entries (${summary.totalQuantity.toLocaleString()} ${summary.unit || 'units'}) for ${summary.materialName} in ${months[selectedMonth]} ${selectedYear}?`,
                                      entries: summary.entries,
                                      materialId: summary.materialId,
                                      unit: summary.unit
                                    });
                                  }}
                                  className="p-2.5 bg-red-50 text-red-600 rounded-xl hover:bg-red-100 transition-colors"
                                  title="Delete Received Material"
                                >
                                  <Trash2 className="w-4 h-4" />
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className={`p-2.5 rounded-xl transition-all ${isExpanded ? 'bg-gray-900 text-white rotate-180' : 'bg-gray-100 text-gray-400'}`}
                              title={isExpanded ? 'Collapse' : 'View Individual Receipts'}
                            >
                              <ChevronDown className="w-4 h-4" />
                            </button>
                          </div>
                        </div>
                      </div>

                      <AnimatePresence>
                        {isExpanded && (
                          <motion.div
                            key={`received-entries-${summary.materialId}`}
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            className="border-t border-gray-100 bg-gray-50/50 overflow-hidden"
                          >
                            <div className="p-6 md:px-8 space-y-3">
                              <div className="flex items-center justify-between px-2">
                                <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">
                                  Individual Receipt Logs ({months[selectedMonth]} {selectedYear})
                                </span>
                              </div>
                              {summary.entries.map((entry) => {
                                const entryDate = new Date(entry.timestamp);
                                const qty = Number(entry.quantity) || 0;
                                const price = Number(entry.unitPrice) || 0;
                                return (
                                  <div
                                    key={entry.id}
                                    className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 bg-white rounded-2xl border border-gray-100 shadow-sm"
                                  >
                                    <div className="space-y-1 min-w-0">
                                      <div className="flex flex-wrap items-center gap-3">
                                        <span className="inline-flex items-center gap-1.5 text-xs font-black text-gray-900">
                                          <Clock className="w-3.5 h-3.5 text-blue-500" />
                                          {isNaN(entryDate.getTime()) ? 'Unknown Date' : entryDate.toLocaleDateString()}
                                        </span>
                                        {entry.userName && (
                                          <span className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                                            By {entry.userName}
                                          </span>
                                        )}
                                      </div>
                                      <p className="text-xs font-medium text-gray-500 truncate">
                                        {entry.note || 'Stock received'}
                                      </p>
                                    </div>

                                    <div className="flex items-center justify-between sm:justify-end gap-6">
                                      <div className="text-left sm:text-right">
                                        <p className="text-sm font-black text-gray-900">
                                          +{qty.toLocaleString()} {summary.unit || ''}
                                        </p>
                                        <p className="text-[10px] font-bold text-gray-400 uppercase tracking-widest">
                                          @ ₹{price.toLocaleString()} = ₹{(qty * price).toLocaleString()}
                                        </p>
                                      </div>

                                      {isAdmin && (
                                        <div className="flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() => openEditModal(entry, summary.unit)}
                                            className="p-2 text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-xl transition-colors"
                                            title="Edit Entry"
                                          >
                                            <Pencil className="w-3.5 h-3.5" />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => {
                                              setActionError(null);
                                              setDeleteAdjustStock(true);
                                              setDeleteTarget({
                                                title: 'Delete Receipt Entry',
                                                subtitle: `Remove ${qty.toLocaleString()} ${summary.unit || 'units'} of ${summary.materialName} from ${isNaN(entryDate.getTime()) ? 'this month' : entryDate.toLocaleDateString()}?`,
                                                entries: [entry],
                                                materialId: summary.materialId,
                                                unit: summary.unit
                                              });
                                            }}
                                            className="p-2 text-red-600 bg-red-50 hover:bg-red-100 rounded-xl transition-colors"
                                            title="Delete Entry"
                                          >
                                            <Trash2 className="w-3.5 h-3.5" />
                                          </button>
                                        </div>
                                      )}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                  );
                })}
              </motion.div>
            ) : (
              <motion.div key="no-received-records" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
                <NoRecordsView months={months} selectedMonth={selectedMonth} selectedYear={selectedYear} />
              </motion.div>
            )
          )}
        </AnimatePresence>
      </div>

      {/* Edit Received Entry Modal */}
      <AnimatePresence>
        {editingEntry && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isSubmitting && setEditingEntry(null)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div
              initial={{ y: 40, opacity: 0, scale: 0.95 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 40, opacity: 0, scale: 0.95 }}
              className="bg-white rounded-[2.5rem] p-8 sm:p-10 max-w-md w-full shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] relative border border-gray-100"
            >
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setEditingEntry(null)}
                className="absolute right-8 top-8 p-3 hover:bg-gray-100 rounded-2xl text-gray-400 transition-all"
              >
                <X className="w-5 h-5" />
              </button>

              <div className="mb-8 pr-10">
                <h3 className="text-2xl font-black text-gray-900 uppercase tracking-tight leading-none">
                  Edit Received Entry
                </h3>
                <p className="text-xs font-bold text-blue-600 mt-2 uppercase tracking-widest">
                  {editingEntry.entry.materialName || 'Material'}
                </p>
              </div>

              <form onSubmit={handleSaveEdit} className="space-y-5">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                      Quantity {editingEntry.unit ? `(${editingEntry.unit})` : ''}
                    </label>
                    <input
                      required
                      type="number"
                      min="1"
                      step="any"
                      className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                      value={editForm.quantity}
                      onChange={(e) => setEditForm(prev => ({ ...prev, quantity: parseFloat(e.target.value) || 0 }))}
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                      Unit Price (₹)
                    </label>
                    <input
                      required
                      type="number"
                      min="0"
                      step="0.01"
                      className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                      value={editForm.unitPrice}
                      onChange={(e) => setEditForm(prev => ({ ...prev, unitPrice: parseFloat(e.target.value) || 0 }))}
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                    Receipt Date
                  </label>
                  <input
                    required
                    type="date"
                    className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner cursor-pointer"
                    value={editForm.date}
                    onChange={(e) => setEditForm(prev => ({ ...prev, date: e.target.value }))}
                  />
                </div>

                <div className="space-y-2">
                  <label className="block text-[10px] font-black text-gray-400 uppercase tracking-widest px-1">
                    Reference / Note
                  </label>
                  <input
                    type="text"
                    className="w-full px-5 py-3.5 bg-gray-50 border-none rounded-2xl font-bold text-gray-900 focus:ring-2 focus:ring-blue-500 outline-none shadow-inner"
                    placeholder="e.g., Purchase Order Received"
                    value={editForm.note}
                    onChange={(e) => setEditForm(prev => ({ ...prev, note: e.target.value }))}
                  />
                </div>

                <div className="p-4 bg-blue-50/70 rounded-2xl border border-blue-100 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-[10px] font-black text-blue-600 uppercase tracking-widest">Updated Value</span>
                    <span className="text-lg font-black text-blue-700">
                      ₹{((Number(editForm.quantity) || 0) * (Number(editForm.unitPrice) || 0)).toLocaleString()}
                    </span>
                  </div>

                  {editingEntry.entry.materialId && editingEntry.entry.materialId !== 'unknown' && (
                    <label className="flex items-start gap-3 cursor-pointer pt-2 border-t border-blue-100">
                      <input
                        type="checkbox"
                        className="mt-0.5 rounded border-blue-300 text-blue-600 focus:ring-blue-500"
                        checked={editForm.adjustStock}
                        onChange={(e) => setEditForm(prev => ({ ...prev, adjustStock: e.target.checked }))}
                      />
                      <span className="text-xs font-bold text-gray-700 leading-snug">
                        Also adjust current inventory stock
                        {(() => {
                          const diff = (Number(editForm.quantity) || 0) - (Number(editingEntry.entry.quantity) || 0);
                          if (diff === 0) return ' (no change)';
                          return ` (${diff > 0 ? '+' : ''}${diff} ${editingEntry.unit || 'units'})`;
                        })()}
                      </span>
                    </label>
                  )}
                </div>

                {actionError && (
                  <p className="text-xs font-bold text-red-600 bg-red-50 p-3 rounded-xl border border-red-100">
                    {actionError}
                  </p>
                )}

                <div className="pt-2 flex gap-3">
                  <button
                    type="button"
                    disabled={isSubmitting}
                    onClick={() => setEditingEntry(null)}
                    className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-200 transition-all"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={isSubmitting}
                    className="flex-1 py-4 bg-gray-900 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-800 transition-all shadow-xl shadow-gray-200 flex items-center justify-center gap-2 disabled:opacity-50"
                  >
                    <Save className="w-4 h-4" />
                    {isSubmitting ? 'Saving...' : 'Save Changes'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Delete Confirmation Modal */}
      <AnimatePresence>
        {deleteTarget && (
          <div className="fixed inset-0 z-[100] flex items-center justify-center p-6">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => !isSubmitting && setDeleteTarget(null)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xl"
            />
            <motion.div
              initial={{ y: 40, opacity: 0, scale: 0.95 }}
              animate={{ y: 0, opacity: 1, scale: 1 }}
              exit={{ y: 40, opacity: 0, scale: 0.95 }}
              className="bg-white rounded-[2.5rem] p-8 sm:p-10 max-w-md w-full shadow-[0_32px_64px_-16px_rgba(0,0,0,0.3)] relative border border-gray-100"
            >
              <div className="w-14 h-14 bg-red-50 text-red-600 rounded-2xl flex items-center justify-center mb-6">
                <AlertTriangle className="w-7 h-7" />
              </div>

              <h3 className="text-2xl font-black text-gray-900 uppercase tracking-tight leading-none">
                {deleteTarget.title}
              </h3>
              <p className="text-sm font-medium text-gray-500 mt-3 leading-relaxed">
                {deleteTarget.subtitle}
              </p>

              {deleteTarget.materialId && deleteTarget.materialId !== 'unknown' && (
                <label className="mt-6 flex items-start gap-3 p-4 bg-gray-50 rounded-2xl border border-gray-100 cursor-pointer">
                  <input
                    type="checkbox"
                    className="mt-0.5 rounded border-gray-300 text-red-600 focus:ring-red-500"
                    checked={deleteAdjustStock}
                    onChange={(e) => setDeleteAdjustStock(e.target.checked)}
                  />
                  <span className="text-xs font-bold text-gray-700 leading-snug">
                    Also deduct this received quantity from current inventory stock
                  </span>
                </label>
              )}

              {actionError && (
                <p className="mt-4 text-xs font-bold text-red-600 bg-red-50 p-3 rounded-xl border border-red-100">
                  {actionError}
                </p>
              )}

              <div className="mt-8 flex gap-3">
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={() => setDeleteTarget(null)}
                  className="flex-1 py-4 bg-gray-100 text-gray-600 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-gray-200 transition-all"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isSubmitting}
                  onClick={handleConfirmDelete}
                  className="flex-1 py-4 bg-red-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-red-700 transition-all shadow-xl shadow-red-200 flex items-center justify-center gap-2 disabled:opacity-50"
                >
                  <Trash2 className="w-4 h-4" />
                  {isSubmitting ? 'Deleting...' : 'Delete'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
}

function NoRecordsView({ months, selectedMonth, selectedYear }: { months: string[], selectedMonth: number, selectedYear: number }) {
  return (
    <div className="py-20 bg-white rounded-[2.5rem] border border-dashed border-gray-200 flex flex-col items-center justify-center text-gray-400">
      <FileText className="w-16 h-16 mb-6 opacity-20" />
      <p className="text-lg font-bold tracking-tight uppercase">No records found for {months[selectedMonth]} {selectedYear}</p>
      <p className="text-sm font-medium mt-2">Try selecting a different time period or category</p>
    </div>
  );
}
